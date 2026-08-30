import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import type { HelperTarget } from "@bluebubbles/admin-contract";
import { minimalChildProcessEnv, type ChildProcessEnvSource } from "../core/childProcessEnv";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";

/**
 * Dormant compatibility implementation for the retired Private API helper.
 *
 * Production composition does not import or instantiate this class, supplies no helper paths, and
 * exposes no working reinjection control. The source remains only as an isolated compatibility
 * reference; it must not be wired back to Messages or FaceTime without the new security review
 * described in the operator runbook.
 */

/** A target app to keep injected, re-evaluated against config each cycle. */
export interface InjectableTarget {
    /** Process + .app name, e.g. "Messages" / "FaceTime". */
    appName: HelperTarget;
    /** Absolute path to the bundled dylib to inject. */
    dylibPath: string;
    /** Re-read each cycle so a runtime config toggle takes effect. */
    isEnabled: () => boolean;
}

export interface HelperReinjectTargetsResult {
    injected: HelperTarget[];
    skipped: HelperTarget[];
}

/** Side-effecting OS calls, injected so the lifecycle is unit-testable. */
export interface HelperProcessRunner {
    /** Resolve the app's executable (tries /System/Applications then /Applications). */
    resolveAppBinary(appName: string): string | null;
    /** Best-effort terminate of the running app; abort kills the exact command child. */
    killApp(appName: string, signal?: AbortSignal): Promise<void>;
    /** Best-effort hide of the app's windows (AppleScript; needs Automation). */
    hideApp(appName: string): Promise<void>;
    /**
     * Launch `binaryPath` with `DYLD_INSERT_LIBRARIES=dylibPath`. The returned promise
     * resolves when the launched process EXITS (so the caller can relaunch), and rejects
     * if it fails to spawn. If `signal` aborts, the spawned process is force-killed so the
     * caller never blocks on a wedged GUI app (e.g. one ignoring SIGTERM at shutdown).
     */
    spawnInjected(binaryPath: string, dylibPath: string, signal?: AbortSignal): Promise<void>;
}

const delay = (ms: number, signal?: AbortSignal): Promise<void> =>
    new Promise(resolve => {
        let settled = false;
        const finish = (): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", finish);
            resolve();
        };
        const timer = setTimeout(finish, ms);
        if (signal?.aborted) finish();
        else signal?.addEventListener("abort", finish, { once: true });
    });

const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 15_000;
const DEFAULT_RELAUNCH_BACKOFF_MS = 1_000;
const DEFAULT_HIDE_DELAY_MS = 5_000;
const DEFAULT_STOP_DRAIN_TIMEOUT_MS = 5_000;
const MAX_STOP_DRAIN_TIMEOUT_MS = 60_000;
const STOP_FAILED_MESSAGE = "helper injection shutdown did not complete";
const HELPER_OPERATION_ABORTED_MESSAGE = "helper operation aborted";
const HELPER_HASH_CHUNK_BYTES = 64 * 1024;
// Current reviewed helpers are below 1 MiB. Leave ample headroom without synchronously hashing an
// attacker-planted sparse/huge regular file during the Electron-to-daemon trust handoff.
const MAX_HELPER_BYTES = 16 * 1024 * 1024;

interface HelperFileFingerprint {
    device: bigint;
    inode: bigint;
    size: bigint;
    sha256: string;
}

class HelperOperationAbortedError extends Error {
    constructor() {
        super(HELPER_OPERATION_ABORTED_MESSAGE);
        this.name = "HelperOperationAbortedError";
    }
}

function throwIfHelperOperationAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw new HelperOperationAbortedError();
}

function waitWithHelperAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return work;
    try {
        throwIfHelperOperationAborted(signal);
    } catch (error) {
        return Promise.reject(error);
    }

    return new Promise<T>((resolve, reject) => {
        let settled = false;
        const finish = (callback: () => void): void => {
            if (settled) return;
            settled = true;
            signal.removeEventListener("abort", onAbort);
            callback();
        };
        const onAbort = (): void => finish(() => reject(new HelperOperationAbortedError()));
        signal.addEventListener("abort", onAbort, { once: true });
        void work.then(
            value => finish(() => resolve(value)),
            error => finish(() => reject(error))
        );
    });
}

function sameHelperSnapshot(before: fs.BigIntStats, after: fs.BigIntStats): boolean {
    return after.isFile() &&
        after.nlink === 1n &&
        before.dev === after.dev &&
        before.ino === after.ino &&
        before.size === after.size &&
        before.mtimeNs === after.mtimeNs &&
        before.ctimeNs === after.ctimeNs;
}

function hashExactHelperBytes(fd: number, size: number): string {
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(HELPER_HASH_CHUNK_BYTES);
    let offset = 0;
    while (offset < size) {
        const bytesRead = fs.readSync(
            fd,
            chunk,
            0,
            Math.min(chunk.length, size - offset),
            offset
        );
        if (bytesRead <= 0) throw new Error("helper ended before its captured size");
        hash.update(chunk.subarray(0, bytesRead));
        offset += bytesRead;
    }
    if (fs.readSync(fd, Buffer.alloc(1), 0, 1, size) !== 0) {
        throw new Error("helper grew while hashing");
    }
    return hash.digest("hex");
}

/**
 * Fingerprint the already host-verified helper through a no-follow descriptor.
 *
 * The Electron parent is still the trust anchor. This snapshot lets the daemon detect a
 * same-user replacement between that handoff and any later injection without trusting path
 * metadata or reading through a final-component symlink.
 */
function fingerprintHelperFile(
    dylibPath: string,
    expectedIdentity?: HelperFileFingerprint
): HelperFileFingerprint | null {
    let fd: number | undefined;
    let fingerprint: HelperFileFingerprint | null;
    try {
        const noFollow = fs.constants.O_NOFOLLOW;
        const nonBlock = fs.constants.O_NONBLOCK;
        // These flags are available on the supported macOS host. Fail closed on any other runtime:
        // omitting either could follow a final symlink or block forever opening a planted FIFO.
        if (typeof noFollow !== "number" || typeof nonBlock !== "number") return null;
        fd = fs.openSync(dylibPath, fs.constants.O_RDONLY | noFollow | nonBlock);
        const before = fs.fstatSync(fd, { bigint: true });
        if (!before.isFile() || before.nlink !== 1n) return null;
        if (before.size > BigInt(MAX_HELPER_BYTES)) return null;
        // Reject replacements and size changes before reading attacker-controlled content.
        if (
            expectedIdentity &&
            (before.dev !== expectedIdentity.device ||
                before.ino !== expectedIdentity.inode ||
                before.size !== expectedIdentity.size)
        ) {
            return null;
        }

        const size = Number(before.size);
        const digest = hashExactHelperBytes(fd, size);
        const between = fs.fstatSync(fd, { bigint: true });
        if (!sameHelperSnapshot(before, between)) return null;

        // A second exact positional pass rejects same-length mutation that a filesystem with
        // coarse timestamps may not expose. Each pass stays within the captured 16 MiB ceiling.
        const confirmation = hashExactHelperBytes(fd, size);
        const after = fs.fstatSync(fd, { bigint: true });
        if (!sameHelperSnapshot(before, after) || digest !== confirmation) return null;

        fingerprint = {
            device: after.dev,
            inode: after.ino,
            size: after.size,
            sha256: digest
        };
    } catch {
        fingerprint = null;
    } finally {
        if (fd !== undefined) {
            try {
                fs.closeSync(fd);
            } catch {
                fingerprint = null;
            }
        }
    }
    return fingerprint;
}

function fingerprintsMatch(expected: HelperFileFingerprint, actual: HelperFileFingerprint | null): boolean {
    return (
        actual !== null &&
        expected.device === actual.device &&
        expected.inode === actual.inode &&
        expected.size === actual.size &&
        expected.sha256 === actual.sha256
    );
}

/**
 * Build the narrowly scoped environment used by helper-related child processes.
 *
 * The injected app needs one loader variable in addition to ordinary user/session values.
 * Passing it explicitly keeps unrelated daemon, cloud, and signing credentials out of the
 * child even when new secrets are added to the parent environment later.
 */
export function helperChildProcessEnv(
    source: ChildProcessEnvSource = process.env,
    dylibPath?: string
): NodeJS.ProcessEnv {
    return minimalChildProcessEnv(source, dylibPath ? { DYLD_INSERT_LIBRARIES: dylibPath } : {});
}

/** The real macOS runner used in production. */
const HELPER_PROCESS_EXIT_MESSAGE = "injected helper process exited unsuccessfully";

class HelperProcessExitError extends Error {
    readonly exitCode: number;

    constructor(exitCode: number) {
        super(HELPER_PROCESS_EXIT_MESSAGE);
        this.name = "HelperProcessExitError";
        this.exitCode = exitCode;
    }
}

export class MacHelperProcessRunner implements HelperProcessRunner {
    resolveAppBinary(appName: string): string | null {
        for (const base of ["/System/Applications", "/Applications"]) {
            const p = `${base}/${appName}.app/Contents/MacOS/${appName}`;
            if (fs.existsSync(p)) return p;
        }
        return null;
    }

    async killApp(appName: string, signal?: AbortSignal): Promise<void> {
        // killall exits non-zero with "No matching processes" when it isn't running — fine.
        try {
            await this.#run("/usr/bin/killall", [appName], signal);
        } catch (error) {
            if (signal?.aborted || error instanceof HelperOperationAbortedError) {
                throw new HelperOperationAbortedError();
            }
        }
    }

    async hideApp(appName: string): Promise<void> {
        const script = `tell application "System Events" to set visible of (every process whose name is "${appName}") to false`;
        await this.#run("/usr/bin/osascript", ["-e", script]).catch(() => undefined);
    }

    spawnInjected(binaryPath: string, dylibPath: string, signal?: AbortSignal): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            // The dylib discovers the socket + secret via the 0600 rendezvous file. The app
            // therefore needs only ordinary user/session values plus this explicit loader path.
            const child = spawn(binaryPath, [], {
                env: helperChildProcessEnv(process.env, dylibPath),
                stdio: "ignore",
                detached: false
            });
            const onAbort = (): void => {
                try {
                    child.kill("SIGKILL");
                } catch {
                    /* already gone */
                }
            };
            let settled = false;
            const finish = (error: unknown | null): void => {
                if (settled) return;
                settled = true;
                signal?.removeEventListener("abort", onAbort);
                if (error === null) resolve();
                else reject(error);
            };
            if (signal) {
                if (signal.aborted) onAbort();
                else signal.addEventListener("abort", onAbort, { once: true });
            }
            child.once("error", error => finish(error));
            child.once("exit", code => {
                finish(code !== null && code !== 0 ? new HelperProcessExitError(code) : null);
            });
        });
    }

    #run(cmd: string, args: string[], signal?: AbortSignal): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            if (signal?.aborted) {
                reject(new HelperOperationAbortedError());
                return;
            }
            const c = spawn(cmd, args, { env: helperChildProcessEnv(), stdio: "ignore" });
            let settled = false;
            const finish = (error: unknown | null): void => {
                if (settled) return;
                settled = true;
                signal?.removeEventListener("abort", onAbort);
                if (error === null) resolve();
                else reject(error);
            };
            const onAbort = (): void => {
                try {
                    c.kill("SIGKILL");
                } catch {
                    /* already gone */
                }
                finish(new HelperOperationAbortedError());
            };
            c.once("error", error => finish(error));
            c.once("exit", code => {
                finish(code === 0 ? null : new Error(`${cmd} exited ${code}`));
            });
            if (signal?.aborted) onAbort();
            else signal?.addEventListener("abort", onAbort, { once: true });
        });
    }
}

export interface HelperInjectorDeps {
    targets: InjectableTarget[];
    runner: HelperProcessRunner;
    logger: Logger;
    /** Pause between kill and relaunch (overridable for tests). Default 1000ms. */
    backoffMs?: number;
    /** Delay before hiding the app window (overridable for tests). Default 5000ms. */
    hideDelayMs?: number;
    /** Finite wait for the exact owned loops and kill operations during shutdown. */
    stopDrainTimeoutMs?: number;
}

export interface HelperInjectorStatus {
    lifecycle: "open" | "stopping" | "stopped";
    stopTimedOut: boolean;
    messagesLoopOwned: boolean;
    faceTimeLoopOwned: boolean;
}

interface HelperLoop {
    promise: Promise<void>;
}

interface HelperGeneration {
    readonly id: number;
    readonly controller: AbortController;
    readonly loops: Map<string, HelperLoop>;
    readonly operations: Set<Promise<unknown>>;
    /** Normalized FIFO for non-shutdown target kills admitted by this generation. */
    killTail: Promise<void>;
    open: boolean;
    stopPromise: Promise<void> | null;
    stopWorkSettled: boolean;
    stopTimedOut: boolean;
}

class HelperInjectorStopError extends Error {
    constructor() {
        super(STOP_FAILED_MESSAGE);
        this.name = "HelperInjectorStopError";
    }
}

const NOOP_STOP_PROMISE = Promise.resolve();

function finiteStopDeadline(value: number | undefined): number {
    if (value === undefined) return DEFAULT_STOP_DRAIN_TIMEOUT_MS;
    if (!Number.isSafeInteger(value) || value < 0) return DEFAULT_STOP_DRAIN_TIMEOUT_MS;
    return Math.min(value, MAX_STOP_DRAIN_TIMEOUT_MS);
}

export class HelperInjector {
    readonly #targets: InjectableTarget[];
    readonly #runner: HelperProcessRunner;
    readonly #logger: Logger;
    readonly #backoffMs: number;
    readonly #hideDelayMs: number;
    readonly #stopDrainTimeoutMs: number;
    /** Immutable descriptor-derived snapshots of targets accepted by the Electron trust gate. */
    readonly #helperBaselines = new Map<InjectableTarget, HelperFileFingerprint | null>();

    #nextGeneration = 0;
    #owner: HelperGeneration | null = null;
    /** Exact shared shutdown fence. A rejected fence stays retained while its generation may live. */
    #stopPromise: Promise<void> | null = null;

    constructor(deps: HelperInjectorDeps) {
        this.#targets = deps.targets;
        this.#runner = deps.runner;
        this.#logger = deps.logger.child({ component: "HelperInjector" });
        this.#backoffMs = deps.backoffMs ?? DEFAULT_RELAUNCH_BACKOFF_MS;
        this.#hideDelayMs = deps.hideDelayMs ?? DEFAULT_HIDE_DELAY_MS;
        this.#stopDrainTimeoutMs = finiteStopDeadline(deps.stopDrainTimeoutMs);
        // Preserve pre-start refresh/reinject compatibility with one initially open generation.
        // Every later generation is created only by an explicit start().
        this.#owner = this.#createGeneration();
        for (const target of this.#targets) {
            this.#helperBaselines.set(target, fingerprintHelperFile(target.dylibPath));
        }
    }

    /** A target exists only when the host supplied a helper directory that passed its trust gate. */
    isAvailable(appName: "Messages" | "FaceTime"): boolean {
        return this.#targets.some(target => {
            const baseline = this.#helperBaselines.get(target);
            return target.appName === appName && baseline !== undefined && baseline !== null;
        });
    }

    /** Fixed, non-secret ownership state; deliberately performs no helper-file revalidation. */
    status(): HelperInjectorStatus {
        const owner = this.#owner;
        return {
            lifecycle: owner === null
                ? "stopped"
                : this.#ownsOpenGeneration(owner)
                  ? "open"
                  : "stopping",
            stopTimedOut: owner?.stopTimedOut ?? false,
            messagesLoopOwned: owner?.loops.has("Messages") ?? false,
            faceTimeLoopOwned: owner?.loops.has("FaceTime") ?? false
        };
    }

    /** Start (non-blocking) the inject loop for every currently-enabled target. */
    async start(): Promise<void> {
        const stopping = this.#stopPromise;
        if (stopping) {
            // A call admitted during shutdown never queues a replacement behind it. A clean stop
            // makes this call a no-op; a retained failed stop propagates its fixed failure.
            await stopping;
            return;
        }
        const owner = this.#owner ?? this.#createAndOwnGeneration();
        if (!this.#ownsOpenGeneration(owner)) return;
        if (this.#targets.length === 0) {
            this.#logger.info("helper injection unavailable; target_count=0 result=disabled");
            return;
        }
        for (const t of this.#targets) this.#ensureLoop(owner, t);
    }

    /** React to a config toggle: spin up newly-enabled loops, kill newly-disabled apps. */
    refresh(): Promise<void> {
        const stopping = this.#stopPromise;
        if (stopping) return stopping.then(() => undefined);
        const owner = this.#owner;
        if (!owner || !this.#ownsOpenGeneration(owner)) return Promise.resolve();
        return this.#trackOperation(owner, async () => {
            if (!this.#ownsOpenGeneration(owner)) return;
            for (const t of this.#targets) {
                if (!this.#ownsOpenGeneration(owner)) return;
                if (t.isEnabled()) {
                    this.#ensureLoop(owner, t);
                } else if (owner.loops.has(t.appName)) {
                    // The running loop re-checks isEnabled() after the app exits, so killing it
                    // makes the loop observe "disabled" and stop relaunching.
                    this.#logger.info(
                        `helper injection target disabled; target=${safeTargetLabel(t.appName)} result=stopping`
                    );
                    await this.#queueControlKill(owner, t.appName);
                }
            }
        });
    }

    /** UI "re-inject" button: kill + (re)start the loop for each enabled target. */
    async reinject(signal?: AbortSignal): Promise<HelperReinjectTargetsResult> {
        const stoppedResult = (): HelperReinjectTargetsResult => ({
            injected: [],
            skipped: this.#targets.map(t => t.appName)
        });
        throwIfHelperOperationAborted(signal);
        const stopping = this.#stopPromise;
        if (stopping) {
            await waitWithHelperAbort(stopping, signal);
            throwIfHelperOperationAborted(signal);
            return stoppedResult();
        }
        const owner = this.#owner;
        if (!owner || !this.#ownsOpenGeneration(owner)) return stoppedResult();
        return this.#trackOperation(owner, async () => {
            throwIfHelperOperationAborted(signal);
            if (!this.#ownsOpenGeneration(owner)) return stoppedResult();
            const injected: HelperTarget[] = [];
            const skipped: HelperTarget[] = [];
            for (const t of this.#targets) {
                throwIfHelperOperationAborted(signal);
                if (!this.#ownsOpenGeneration(owner)) return stoppedResult();
                if (!t.isEnabled() || !this.#hasExpectedHelper(t)) {
                    skipped.push(t.appName);
                    continue;
                }
                await this.#queueControlKill(owner, t.appName, signal);
                throwIfHelperOperationAborted(signal);
                if (!this.#ownsOpenGeneration(owner)) return stoppedResult();
                this.#ensureLoop(owner, t);
                injected.push(t.appName);
            }
            throwIfHelperOperationAborted(signal);
            if (!this.#ownsOpenGeneration(owner)) return stoppedResult();
            this.#logger.info(
                `helper reinject requested; result=scheduled injected_count=${injected.length} skipped_count=${skipped.length}`
            );
            throwIfHelperOperationAborted(signal);
            if (!this.#ownsOpenGeneration(owner)) return stoppedResult();
            return { injected, skipped };
        });
    }

    stop(): Promise<void> {
        if (this.#stopPromise) return this.#stopPromise;
        const owner = this.#owner;
        if (!owner) return NOOP_STOP_PROMISE;

        // Close admission synchronously. #stopGeneration deliberately yields before abort/kill so
        // this exact Promise can be installed before an AbortSignal listener settles a loop.
        owner.open = false;
        const stopping = this.#stopGeneration(owner);
        owner.stopPromise = stopping;
        this.#stopPromise = stopping;
        void stopping.then(
            () => {
                if (this.#stopPromise === stopping) this.#stopPromise = null;
            },
            () => {
                if (this.#stopPromise === stopping && this.#owner !== owner) this.#stopPromise = null;
            }
        );
        return stopping;
    }

    #createGeneration(): HelperGeneration {
        return {
            id: ++this.#nextGeneration,
            controller: new AbortController(),
            loops: new Map(),
            operations: new Set(),
            killTail: Promise.resolve(),
            open: true,
            stopPromise: null,
            stopWorkSettled: false,
            stopTimedOut: false
        };
    }

    #createAndOwnGeneration(): HelperGeneration {
        const owner = this.#createGeneration();
        this.#owner = owner;
        return owner;
    }

    #ownsOpenGeneration(owner: HelperGeneration): boolean {
        return this.#owner === owner && owner.open && !owner.controller.signal.aborted;
    }

    #ownsLoop(owner: HelperGeneration, t: InjectableTarget, loop: HelperLoop): boolean {
        return this.#ownsOpenGeneration(owner) && owner.loops.get(t.appName) === loop;
    }

    #trackOperation<T>(owner: HelperGeneration, action: () => Promise<T>): Promise<T> {
        const operation = Promise.resolve().then(action);
        owner.operations.add(operation);
        void operation.then(
            () => owner.operations.delete(operation),
            () => owner.operations.delete(operation)
        );
        return operation;
    }

    #queueControlKill(
        owner: HelperGeneration,
        appName: string,
        signal?: AbortSignal
    ): Promise<void> {
        const work = owner.killTail.then(async () => {
            throwIfHelperOperationAborted(signal);
            if (!this.#ownsOpenGeneration(owner)) return;
            await this.#runner.killApp(appName, signal);
        });
        // Publish the next tail before physical work can begin. A failed kill rejects its owning
        // operation but cannot poison later admissions. Shutdown deliberately bypasses this queue
        // so it can abort the generation and issue its exact best-effort termination immediately.
        owner.killTail = work.then(
            () => undefined,
            () => undefined
        );
        return work;
    }

    #ensureLoop(owner: HelperGeneration, t: InjectableTarget): void {
        if (!this.#ownsOpenGeneration(owner) || owner.loops.has(t.appName) || !t.isEnabled()) return;
        const loop: HelperLoop = { promise: NOOP_STOP_PROMISE };
        owner.loops.set(t.appName, loop);
        loop.promise = this.#runLoop(owner, t, loop).finally(() => {
            if (owner.loops.get(t.appName) === loop) owner.loops.delete(t.appName);
        });
    }

    async #stopGeneration(owner: HelperGeneration): Promise<void> {
        await Promise.resolve();
        if (this.#owner !== owner || owner.open) return;

        // Snapshot every admitted operation and loop before abort can settle either synchronously.
        // Each injected app is the exact child owned by spawnInjected(); aborting the generation
        // terminates that handle. Never issue a name-wide killall here: a configured-but-disabled
        // target, or a replacement launched by another app, is not this generation's process.
        const exactWork: Promise<unknown>[] = [
            ...owner.operations,
            ...[...owner.loops.values()].map(loop => loop.promise)
        ];
        owner.controller.abort();
        const settled = Promise.allSettled(exactWork).then(() => {
            owner.stopWorkSettled = true;
            this.#releaseTimedOutOwner(owner);
        });

        if (await this.#settlesWithin(settled, this.#stopDrainTimeoutMs)) {
            this.#detachOwner(owner);
            return;
        }

        owner.stopTimedOut = true;
        this.#releaseTimedOutOwner(owner);
        if (this.#owner !== owner) return;
        this.#logger.error("helper injection shutdown deadline expired; result=ownership_retained");
        throw new HelperInjectorStopError();
    }

    #detachOwner(owner: HelperGeneration): void {
        if (this.#owner === owner) this.#owner = null;
    }

    #releaseTimedOutOwner(owner: HelperGeneration): void {
        if (!owner.stopTimedOut || !owner.stopWorkSettled || this.#owner !== owner) return;
        this.#detachOwner(owner);
        if (this.#stopPromise === owner.stopPromise) this.#stopPromise = null;
    }

    async #settlesWithin(work: Promise<unknown>, timeoutMs: number): Promise<boolean> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const result = await Promise.race([
            work.then(() => true),
            new Promise<false>(resolve => {
                timer = setTimeout(() => resolve(false), timeoutMs);
            })
        ]);
        if (timer) clearTimeout(timer);
        return result;
    }

    async #runLoop(owner: HelperGeneration, t: InjectableTarget, loop: HelperLoop): Promise<void> {
        if (!this.#ownsLoop(owner, t, loop) || !this.#hasExpectedHelper(t)) return;
        const binary = this.#runner.resolveAppBinary(t.appName);
        if (!binary) {
            this.#logger.warn(
                `helper injection skipped; target=${safeTargetLabel(t.appName)} result=binary_missing`
            );
            return;
        }

        let failures = 0;
        let lastErrorAt = 0;
        while (this.#ownsLoop(owner, t, loop) && t.isEnabled() && failures < MAX_FAILURES) {
            // Check before runner side effects, then again immediately before dyld sees the path.
            if (!this.#hasExpectedHelper(t)) return;
            try {
                await this.#queueControlKill(owner, t.appName);
                if (!this.#ownsLoop(owner, t, loop)) break;
                await delay(this.#backoffMs, owner.controller.signal);
                if (!this.#ownsLoop(owner, t, loop) || !t.isEnabled()) break;
                if (!this.#hasExpectedHelper(t)) return;

                this.#logger.info(
                    `helper injection started; target=${safeTargetLabel(t.appName)} attempt=${
                        failures + 1
                    } result=spawn_requested`
                );
                const exited = this.#runner.spawnInjected(binary, t.dylibPath, owner.controller.signal);
                // Hide the window once it's up so the server box stays uncluttered.
                const hideTimer = setTimeout(() => {
                    if (!this.#ownsLoop(owner, t, loop) || !t.isEnabled()) return;
                    // Admit the async hide before yielding. Shutdown must own this exact osascript
                    // operation so an old generation cannot finish late and hide its replacement.
                    void this.#trackOperation(owner, async () => {
                        if (!this.#ownsLoop(owner, t, loop) || !t.isEnabled()) return;
                        await this.#runner.hideApp(t.appName);
                    });
                }, this.#hideDelayMs);
                try {
                    await exited;
                } finally {
                    clearTimeout(hideTimer); // also covers the spawn-reject path
                }

                // The app ran and exited on its own — that's a success, not a failure.
                failures = 0;
                if (!this.#ownsLoop(owner, t, loop) || !t.isEnabled()) break;
                this.#logger.info(
                    `helper injection process exited; target=${safeTargetLabel(t.appName)} result=relaunching`
                );
            } catch (error) {
                if (!this.#ownsLoop(owner, t, loop) || !t.isEnabled()) break;
                // A crash long after the last one resets the counter (steady-state restart,
                // not a tight crash loop).
                if (Date.now() - lastErrorAt > FAILURE_WINDOW_MS) failures = 0;
                failures += 1;
                lastErrorAt = Date.now();
                this.#logger.warn(
                    `helper injection failed; target=${safeTargetLabel(t.appName)} attempt=${failures} max_attempts=${
                        MAX_FAILURES
                    } result=retrying; ${formatSafeErrorMetadata(error)}`
                );
                await delay(this.#backoffMs, owner.controller.signal);
            }
        }
        if (failures >= MAX_FAILURES && this.#ownsLoop(owner, t, loop)) {
            this.#logger.error(
                `helper injection stopped; target=${safeTargetLabel(t.appName)} attempts=${MAX_FAILURES} result=failure_cap`
            );
        }
    }

    #hasExpectedHelper(t: InjectableTarget): boolean {
        const baseline = this.#helperBaselines.get(t) ?? null;
        if (baseline && fingerprintsMatch(baseline, fingerprintHelperFile(t.dylibPath, baseline))) return true;
        this.#logger.error(
            `helper injection skipped; target=${safeTargetLabel(t.appName)} result=dylib_integrity_rejected`
        );
        return false;
    }
}

/** Never retain a runtime-derived application name in diagnostics. */
function safeTargetLabel(appName: unknown): "messages" | "facetime" | "unsupported" {
    if (appName === "Messages") return "messages";
    if (appName === "FaceTime") return "facetime";
    return "unsupported";
}
