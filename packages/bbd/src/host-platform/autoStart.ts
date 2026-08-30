import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import fs, { promises as fsp } from "node:fs";
import type {
    AutoStartRuntimeState as SharedAutoStartRuntimeState,
    AutoStartRuntimeStatus as SharedAutoStartRuntimeStatus
} from "@bluebubbles/admin-contract";
import { generateLaunchAgentPlist } from "./launchd";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";

/** The values the "Auto Start Method" dropdown persists (config `autoStartMethod`). */
export type AutoStartMethod = "unset" | "login-item";

export type AutoStartRuntimeState = SharedAutoStartRuntimeState;

/** Non-sensitive latest-attempt truth; it does not claim launchd accepted or ran the agent. */
export type AutoStartRuntimeStatus = Readonly<SharedAutoStartRuntimeStatus>;

/**
 * The LaunchAgent label / plist filename stem. Matches the app bundle id (electron-builder
 * `appId: "com.gator.server"`) so it's stable and recognizable in ~/Library/LaunchAgents.
 */
export const AUTO_START_LABEL = "com.gator.server";

/** Tiny filesystem surface so tests can inject a fake instead of touching ~/Library/LaunchAgents. */
export interface AutoStartFs {
    mkdir(dir: string): Promise<void>;
    writeFile(file: string, content: string): Promise<void>;
    /** Remove the exact login item, returning false only when it was safely confirmed missing. */
    remove(file: string): Promise<boolean>;
}

const LAUNCH_AGENT_MODE = 0o644;
const MACOS_O_NOFOLLOW_ANY = 0x20000000;

type FileHandle = Awaited<ReturnType<typeof fsp.open>>;

interface PathIdentity {
    dev: string;
    ino: string;
}

interface PinnedAgentDirectory {
    requestedPath: string;
    canonicalPath: string;
    identity: PathIdentity;
    handle: FileHandle;
}

class AutoStartCommitOutcomeUnknownError extends Error {}

const nodeFs: AutoStartFs = {
    mkdir: dir => fsp.mkdir(dir, { recursive: true }).then(() => undefined),
    writeFile: installLaunchAgentFile,
    remove: removeLaunchAgentFile
};

export interface AutoStartServiceDeps {
    /**
     * Absolute path to the program launchd should run at login — the Gator.app executable, which
     * the Electron shell passes to the daemon as `BBD_APP_EXE` (`app.getPath("exe")`). A headless
     * or dev run has none, which simply disables the feature (there's nothing to launch).
     */
    programPath: string | undefined;
    logger: Logger;
    /** Defaults to ~/Library/LaunchAgents; injectable for tests. */
    agentDir?: string;
    /** The plist label / filename stem; injectable for tests. */
    label?: string;
    /** Optional log file paths for the launched process (aids debugging a silent startup). */
    stdoutPath?: string;
    stderrPath?: string;
    /** Injectable filesystem for tests. */
    fs?: AutoStartFs;
}

/**
 * Implements the "Auto Start Method" setting by placing (or removing) a per-user launchd
 * LaunchAgent plist in ~/Library/LaunchAgents. macOS auto-loads that folder at login, so the
 * setting takes effect at the NEXT login.
 *
 * Why file-only (no live `launchctl bootstrap`/`bootout`): the agent supervises the very app this
 * daemon runs inside. Booting it out live would kill the running app; a `bootstrap` with
 * `RunAtLoad` while an instance is already running would start a second copy that the app's
 * single-instance lock immediately quits. Writing/removing the plist file is safe, sufficient,
 * and future-proof for the headless model.
 *
 * The plist deliberately does NOT set KeepAlive: it starts the app at login but does not relaunch
 * it when the user quits — so quitting the app actually quits it.
 *
 *  - "login-item":  write the plist  -> starts at login (no crash-restart).
 *  - "unset"/other: remove the plist -> does not auto-start.
 */
export class AutoStartService {
    readonly #programPath: string | undefined;
    readonly #logger: Logger;
    readonly #agentDir: string;
    readonly #label: string;
    readonly #stdoutPath: string | undefined;
    readonly #stderrPath: string | undefined;
    readonly #fs: AutoStartFs;
    /** Serialize boot and live config reconciliation so an older filesystem write cannot land last. */
    #applyTail: Promise<void> = Promise.resolve();
    #statusGeneration = 0;
    #runtimeStatus: AutoStartRuntimeStatus = {
        configuredMethod: null,
        state: "not_reconciled"
    };

    constructor(deps: AutoStartServiceDeps) {
        this.#programPath = deps.programPath;
        this.#logger = deps.logger.child({ component: "AutoStartService" });
        this.#agentDir = deps.agentDir ?? path.join(os.homedir(), "Library", "LaunchAgents");
        this.#label = deps.label ?? AUTO_START_LABEL;
        this.#stdoutPath = deps.stdoutPath;
        this.#stderrPath = deps.stderrPath;
        this.#fs = deps.fs ?? nodeFs;
    }

    plistPath(): string {
        return path.join(this.#agentDir, `${this.#label}.plist`);
    }

    /** Return a detached snapshot so a caller cannot mutate the service's status authority. */
    status(): AutoStartRuntimeStatus {
        return { ...this.#runtimeStatus };
    }

    /** Reconcile the on-disk LaunchAgent to `method`; filesystem failures are contained and logged. */
    apply(method: AutoStartMethod | string | undefined): Promise<void> {
        const configuredMethod: AutoStartMethod = method === "login-item" ? "login-item" : "unset";
        const generation = ++this.#statusGeneration;
        this.#runtimeStatus = configuredMethod === "login-item"
            ? { configuredMethod: "login-item", state: "reconciling" }
            : { configuredMethod: "unset", state: "reconciling" };
        const operation = this.#applyTail.then(() => this.#applyOnce(configuredMethod, generation));
        // Keep the internal tail usable even if a future change accidentally lets one operation
        // reject. The caller still observes that operation's result; later saved intent is never
        // skipped merely because an earlier reconciliation failed.
        this.#applyTail = operation.catch(() => undefined);
        return operation;
    }

    async #applyOnce(method: AutoStartMethod, generation: number): Promise<void> {
        let terminalState: AutoStartRuntimeState | null = null;
        let terminalLog: { level: "info" | "warn"; message: string } | null = null;
        try {
            if (method === "unset") {
                const removed = await this.#disable();
                terminalState = "disabled_next_login";
                this.#publishStatus(generation, {
                    configuredMethod: "unset",
                    state: "disabled_next_login"
                });
                if (removed) {
                    terminalLog = {
                        level: "info",
                        message: "auto-start: apply complete; method=disable; result=removed-next-login"
                    };
                }
            } else if (!this.#programPath) {
                terminalState = "program_unavailable";
                this.#publishStatus(generation, {
                    configuredMethod: "login-item",
                    state: "program_unavailable"
                });
                terminalLog = {
                    level: "warn",
                    message: "auto-start: apply skipped; method=login-item; result=program-unavailable"
                };
            } else {
                const xml = generateLaunchAgentPlist({
                    label: this.#label,
                    programPath: this.#programPath,
                    // No KeepAlive: start at login, but don't relaunch when the user quits.
                    keepAlive: false,
                    runAtLoad: true,
                    ...(this.#stdoutPath ? { stdoutPath: this.#stdoutPath } : {}),
                    ...(this.#stderrPath ? { stderrPath: this.#stderrPath } : {})
                });
                await this.#fs.mkdir(this.#agentDir);
                await this.#fs.writeFile(this.plistPath(), xml);
                terminalState = "enabled_next_login";
                this.#publishStatus(generation, {
                    configuredMethod: "login-item",
                    state: "enabled_next_login"
                });
                terminalLog = {
                    level: "info",
                    message: "auto-start: apply complete; method=login-item; result=enabled-next-login"
                };
            }
        } catch (err) {
            if (terminalState === null) {
                const failureState = err instanceof AutoStartCommitOutcomeUnknownError
                    ? "outcome_unconfirmed"
                    : "failed";
                this.#publishStatus(
                    generation,
                    method === "login-item"
                        ? { configuredMethod: "login-item", state: failureState }
                        : { configuredMethod: "unset", state: failureState }
                );
            }
            const commitPhase = err instanceof AutoStartCommitOutcomeUnknownError ? "phase=commit; " : "";
            terminalLog = {
                level: "warn",
                message:
                    `auto-start: apply failed; method=${method === "login-item" ? "login-item" : "disable"}; ` +
                    `outcome=not-confirmed; ${commitPhase}${formatSafeErrorMetadata(err)}`
            };
        }
        if (terminalLog?.level === "info") this.#logger.info(terminalLog.message);
        if (terminalLog?.level === "warn") this.#logger.warn(terminalLog.message);
    }

    #publishStatus(generation: number, status: AutoStartRuntimeStatus): void {
        if (generation !== this.#statusGeneration) return;
        this.#runtimeStatus = status;
    }

    async #disable(): Promise<boolean> {
        // The filesystem operation itself owns the missing-vs-removed decision; a separate
        // access() check would introduce a race and can misclassify EACCES/EIO as absence.
        return this.#fs.remove(this.plistPath());
    }
}

async function installLaunchAgentFile(file: string, content: string): Promise<void> {
    const resolvedFile = path.resolve(file);
    const requestedDirectory = path.dirname(resolvedFile);
    const finalName = path.basename(resolvedFile);
    const directory = await openPinnedAgentDirectory(requestedDirectory);
    const finalPath = path.join(directory.canonicalPath, finalName);
    const payload = Buffer.from(content, "utf8");
    let temporaryHandle: FileHandle | undefined;
    let temporaryPath = "";
    let temporaryIdentity: PathIdentity | undefined;
    let renamed = false;
    let primaryError: unknown;
    let cleanupError: unknown;

    try {
        await assertPinnedAgentDirectory(directory);
        const existingIdentity = await replaceableFinalIdentity(finalPath);
        temporaryPath = path.join(
            directory.canonicalPath,
            `.${finalName}.${process.pid}.${randomUUID()}.partial`
        );
        temporaryHandle = await fsp.open(
            temporaryPath,
            noFollowFlags(
                fs.constants.O_WRONLY |
                    fs.constants.O_CREAT |
                    fs.constants.O_EXCL |
                    fs.constants.O_NONBLOCK
            ),
            LAUNCH_AGENT_MODE
        );
        const openedStats = await temporaryHandle.stat({ bigint: true });
        assertSafeRegularFile(openedStats);
        if (openedStats.size !== 0n) throw new Error("Auto-start stage was not empty.");
        temporaryIdentity = identityOf(openedStats);
        await assertSafeFilePath(temporaryPath, temporaryHandle, temporaryIdentity, 0n);

        await writeComplete(temporaryHandle, payload);
        await assertSafeFilePath(
            temporaryPath,
            temporaryHandle,
            temporaryIdentity,
            BigInt(payload.byteLength)
        );
        await assertPinnedAgentDirectory(directory);
        await temporaryHandle.sync();
        await assertSafeFilePath(
            temporaryPath,
            temporaryHandle,
            temporaryIdentity,
            BigInt(payload.byteLength)
        );
        await assertPinnedAgentDirectory(directory);

        const completedHandle = temporaryHandle;
        temporaryHandle = undefined;
        await completedHandle.close();

        await assertPinnedAgentDirectory(directory);
        await assertOwnedPath(temporaryPath, temporaryIdentity, BigInt(payload.byteLength));
        await assertFinalUnchanged(finalPath, existingIdentity);
        try {
            await fsp.rename(temporaryPath, finalPath);
        } catch {
            throw new AutoStartCommitOutcomeUnknownError();
        }
        renamed = true;

        try {
            await assertOwnedPath(finalPath, temporaryIdentity, BigInt(payload.byteLength));
            await assertPinnedAgentDirectory(directory);
            await directory.handle.sync();
            await assertOwnedPath(finalPath, temporaryIdentity, BigInt(payload.byteLength));
            await assertPinnedAgentDirectory(directory);
        } catch {
            throw new AutoStartCommitOutcomeUnknownError();
        }
    } catch (error) {
        primaryError = error;
    }

    if (temporaryHandle) {
        const ownedHandle = temporaryHandle;
        // The local now owns the sole close; invalidate the outer cleanup slot first.
        // eslint-disable-next-line no-useless-assignment
        temporaryHandle = undefined;
        try {
            await ownedHandle.close();
        } catch (error) {
            cleanupError ??= error;
        }
    }
    if (!renamed && temporaryIdentity) {
        try {
            await removeIfOwned(temporaryPath, temporaryIdentity);
        } catch (error) {
            cleanupError ??= error;
        }
    }
    try {
        await directory.handle.close();
    } catch (error) {
        cleanupError ??= error;
    }

    if (primaryError !== undefined) throw primaryError;
    if (cleanupError !== undefined) {
        if (renamed) throw new AutoStartCommitOutcomeUnknownError();
        throw cleanupError;
    }
}

async function removeLaunchAgentFile(file: string): Promise<boolean> {
    const resolvedFile = path.resolve(file);
    const requestedDirectory = path.dirname(resolvedFile);

    // Missing is the only quiet precondition. Once a directory entry was observed, every later
    // failure is a real inspection/removal failure rather than evidence that auto-start was off.
    try {
        await fsp.lstat(requestedDirectory, { bigint: true });
    } catch (error) {
        if (isMissing(error)) return false;
        throw error;
    }

    const directory = await openPinnedAgentDirectory(requestedDirectory);
    const finalPath = path.join(directory.canonicalPath, path.basename(resolvedFile));
    let targetHandle: FileHandle | undefined;
    let targetIdentity: PathIdentity | undefined;
    let targetSize: bigint;
    let missing = false;
    let unlinkDispatched = false;
    let primaryError: unknown;
    let cleanupError: unknown;

    try {
        await assertPinnedAgentDirectory(directory);
        let initialStats: fs.BigIntStats | undefined;
        try {
            initialStats = await fsp.lstat(finalPath, { bigint: true });
        } catch (error) {
            if (!isMissing(error)) throw error;
            await assertPinnedAgentDirectory(directory);
            missing = true;
        }

        if (initialStats) {
            assertSafeRegularFile(initialStats);
            targetIdentity = identityOf(initialStats);
            targetSize = initialStats.size;
            targetHandle = await fsp.open(
                finalPath,
                noFollowFlags(fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
            );
            await assertSafeFilePath(finalPath, targetHandle, targetIdentity, targetSize);
            await assertPinnedAgentDirectory(directory);
            await assertSafeFilePath(finalPath, targetHandle, targetIdentity, targetSize);

            unlinkDispatched = true;
            try {
                await fsp.unlink(finalPath);
            } catch {
                throw new AutoStartCommitOutcomeUnknownError();
            }

            try {
                await assertUnlinkedFileHandle(targetHandle, targetIdentity, targetSize);
                await assertPathMissing(finalPath);
                await assertPinnedAgentDirectory(directory);
                await directory.handle.sync();
                await assertUnlinkedFileHandle(targetHandle, targetIdentity, targetSize);
                await assertPathMissing(finalPath);
                await assertPinnedAgentDirectory(directory);
            } catch {
                throw new AutoStartCommitOutcomeUnknownError();
            }
        }
    } catch (error) {
        primaryError = error;
    }

    if (targetHandle) {
        const ownedHandle = targetHandle;
        // The local now owns the sole close; invalidate the outer cleanup slot first.
        // eslint-disable-next-line no-useless-assignment
        targetHandle = undefined;
        try {
            await ownedHandle.close();
        } catch (error) {
            cleanupError ??= error;
        }
    }
    try {
        await directory.handle.close();
    } catch (error) {
        cleanupError ??= error;
    }

    if (primaryError !== undefined) throw primaryError;
    if (cleanupError !== undefined) {
        if (unlinkDispatched) throw new AutoStartCommitOutcomeUnknownError();
        throw cleanupError;
    }
    return !missing;
}

async function openPinnedAgentDirectory(requestedPath: string): Promise<PinnedAgentDirectory> {
    const resolvedPath = path.resolve(requestedPath);
    const requestedStats = await fsp.lstat(resolvedPath, { bigint: true });
    if (!requestedStats.isDirectory() || requestedStats.isSymbolicLink()) {
        throw new Error("Auto-start directory is not a real directory.");
    }
    const canonicalPath = await fsp.realpath(resolvedPath);
    const handle = await fsp.open(
        canonicalPath,
        noFollowFlags(fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0))
    );
    try {
        const [descriptorStats, pathStats, currentRequestedStats, currentCanonicalPath] =
            await Promise.all([
                handle.stat({ bigint: true }),
                fsp.lstat(canonicalPath, { bigint: true }),
                fsp.lstat(resolvedPath, { bigint: true }),
                fsp.realpath(resolvedPath)
            ]);
        assertRealDirectory(descriptorStats);
        assertRealDirectory(pathStats);
        assertRealDirectory(currentRequestedStats);
        const identity = identityOf(descriptorStats);
        if (
            currentCanonicalPath !== canonicalPath ||
            !sameIdentity(identity, identityOf(pathStats)) ||
            !sameIdentity(identity, identityOf(currentRequestedStats))
        ) {
            throw new Error("Auto-start directory changed identity.");
        }
        return { requestedPath: resolvedPath, canonicalPath, identity, handle };
    } catch (error) {
        await handle.close().catch(() => undefined);
        throw error;
    }
}

async function assertPinnedAgentDirectory(directory: PinnedAgentDirectory): Promise<void> {
    const [descriptorStats, pathStats, requestedStats, currentCanonicalPath] = await Promise.all([
        directory.handle.stat({ bigint: true }),
        fsp.lstat(directory.canonicalPath, { bigint: true }),
        fsp.lstat(directory.requestedPath, { bigint: true }),
        fsp.realpath(directory.requestedPath)
    ]);
    assertRealDirectory(descriptorStats);
    assertRealDirectory(pathStats);
    assertRealDirectory(requestedStats);
    if (
        currentCanonicalPath !== directory.canonicalPath ||
        !sameIdentity(directory.identity, identityOf(descriptorStats)) ||
        !sameIdentity(directory.identity, identityOf(pathStats)) ||
        !sameIdentity(directory.identity, identityOf(requestedStats))
    ) {
        throw new Error("Auto-start directory changed identity.");
    }
}

async function writeComplete(handle: FileHandle, payload: Buffer): Promise<void> {
    let offset = 0;
    while (offset < payload.byteLength) {
        const { bytesWritten } = await handle.write(
            payload,
            offset,
            payload.byteLength - offset,
            offset
        );
        if (
            !Number.isSafeInteger(bytesWritten) ||
            bytesWritten <= 0 ||
            bytesWritten > payload.byteLength - offset
        ) {
            throw new Error("Auto-start write did not make valid progress.");
        }
        offset += bytesWritten;
    }
}

async function replaceableFinalIdentity(finalPath: string): Promise<PathIdentity | null> {
    try {
        const stats = await fsp.lstat(finalPath, { bigint: true });
        assertSafeRegularFile(stats);
        return identityOf(stats);
    } catch (error) {
        if (isMissing(error)) return null;
        throw error;
    }
}

async function assertFinalUnchanged(
    finalPath: string,
    expected: PathIdentity | null
): Promise<void> {
    try {
        const stats = await fsp.lstat(finalPath, { bigint: true });
        assertSafeRegularFile(stats);
        if (expected === null || !sameIdentity(expected, identityOf(stats))) {
            throw new Error("Auto-start final changed identity.");
        }
    } catch (error) {
        if (isMissing(error) && expected === null) return;
        throw error;
    }
}

async function assertSafeFilePath(
    filePath: string,
    handle: FileHandle,
    expected: PathIdentity,
    expectedSize: bigint
): Promise<void> {
    const [descriptorStats, pathStats] = await Promise.all([
        handle.stat({ bigint: true }),
        fsp.lstat(filePath, { bigint: true })
    ]);
    assertSafeRegularFile(descriptorStats);
    assertSafeRegularFile(pathStats);
    if (
        !sameIdentity(expected, identityOf(descriptorStats)) ||
        !sameIdentity(expected, identityOf(pathStats)) ||
        descriptorStats.size !== expectedSize ||
        pathStats.size !== expectedSize
    ) {
        throw new Error("Auto-start stage changed identity.");
    }
}

async function assertOwnedPath(
    filePath: string,
    expected: PathIdentity,
    expectedSize: bigint
): Promise<void> {
    const stats = await fsp.lstat(filePath, { bigint: true });
    assertSafeRegularFile(stats);
    if (!sameIdentity(expected, identityOf(stats)) || stats.size !== expectedSize) {
        throw new Error("Auto-start file changed identity.");
    }
}

async function assertUnlinkedFileHandle(
    handle: FileHandle,
    expected: PathIdentity,
    expectedSize: bigint
): Promise<void> {
    const stats = await handle.stat({ bigint: true });
    if (
        !stats.isFile() ||
        stats.isSymbolicLink() ||
        stats.nlink !== 0n ||
        !sameIdentity(expected, identityOf(stats)) ||
        stats.size !== expectedSize
    ) {
        throw new Error("Auto-start removed file identity could not be confirmed.");
    }
}

async function assertPathMissing(filePath: string): Promise<void> {
    try {
        await fsp.lstat(filePath, { bigint: true });
    } catch (error) {
        if (isMissing(error)) return;
        throw error;
    }
    throw new Error("Auto-start file still exists after removal.");
}

async function removeIfOwned(filePath: string, expected: PathIdentity): Promise<void> {
    try {
        const stats = await fsp.lstat(filePath, { bigint: true });
        if (
            stats.isFile() &&
            !stats.isSymbolicLink() &&
            stats.nlink === 1n &&
            sameIdentity(expected, identityOf(stats))
        ) {
            await fsp.unlink(filePath);
        }
    } catch (error) {
        if (!isMissing(error)) throw error;
    }
}

function assertRealDirectory(stats: fs.BigIntStats): void {
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
        throw new Error("Auto-start directory is not a real directory.");
    }
}

function assertSafeRegularFile(stats: fs.BigIntStats): void {
    if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1n) {
        throw new Error("Auto-start file is not a regular single-link file.");
    }
}

function noFollowFlags(flags: number): number {
    if (process.platform === "darwin") return flags | MACOS_O_NOFOLLOW_ANY;
    if (typeof fs.constants.O_NOFOLLOW !== "number") {
        throw new Error("No-follow file opens are unavailable.");
    }
    return flags | fs.constants.O_NOFOLLOW;
}

function identityOf(stats: { dev: bigint | number; ino: bigint | number }): PathIdentity {
    return { dev: String(stats.dev), ino: String(stats.ino) };
}

function sameIdentity(left: PathIdentity, right: PathIdentity): boolean {
    return left.dev === right.dev && left.ino === right.ino;
}

function isMissing(error: unknown): boolean {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
}
