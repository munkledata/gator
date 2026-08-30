import fs from "node:fs";
import path from "node:path";

export const STARTUP_ERROR_LOG_FILE = "startup-error.log";
export const STARTUP_ERROR_LOG_MAX_BYTES = 256 * 1024;
export const STARTUP_ERROR_LOG_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const STARTUP_ERROR_LOG_OMISSION_LINE = "[startup error entry omitted: input exceeded 256 KiB]\n";

const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;
const MACOS_O_NOFOLLOW_ANY = 0x20000000;
const MACOS_SYSTEM_ALIASES = new Map([
    ["/var", "/private/var"],
    ["/tmp", "/private/tmp"],
    ["/etc", "/private/etc"]
]);

interface PathIdentity {
    dev: bigint;
    ino: bigint;
}

interface PreparedDirectory {
    path: string;
    identity: PathIdentity;
}

interface OpenedLogFile {
    fd: number;
    stats: fs.BigIntStats;
    identity: PathIdentity;
}

export interface StartupErrorLoggerOptions {
    /** Injectable wall clock for exact retention-boundary tests. */
    now?: () => number;
    /** Injectable effective uid for ownership tests. */
    getCurrentUid?: () => number | undefined;
}

function isErrno(error: unknown, code: string): boolean {
    return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === code;
}

function identityOf(stats: { dev: bigint; ino: bigint }): PathIdentity {
    return { dev: stats.dev, ino: stats.ino };
}

function sameIdentity(left: PathIdentity, right: PathIdentity): boolean {
    return left.dev === right.dev && left.ino === right.ino;
}

function hasMode(stats: fs.BigIntStats, expected: number): boolean {
    return Number(stats.mode & BigInt(0o777)) === expected;
}

function noFollowFlags(flags: number): number {
    if (typeof fs.constants.O_NOFOLLOW !== "number") throw new Error("no-follow file opens are unavailable");
    return flags | (process.platform === "darwin" ? MACOS_O_NOFOLLOW_ANY : fs.constants.O_NOFOLLOW);
}

function currentUid(options: StartupErrorLoggerOptions): bigint {
    const value = (options.getCurrentUid ?? (() => process.geteuid?.()))();
    if (value === undefined || !Number.isInteger(value) || value < 0) {
        throw new Error("current-user ownership checks are unavailable");
    }
    return BigInt(value);
}

function assertOwnedDirectory(stats: fs.BigIntStats, uid: bigint): void {
    if (!stats.isDirectory() || stats.isSymbolicLink() || stats.uid !== uid) {
        throw new Error("startup log parent is not an owner-controlled real directory");
    }
}

function assertOwnedSingleLinkFile(stats: fs.BigIntStats, uid: bigint): void {
    if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== BigInt(1) || stats.uid !== uid) {
        throw new Error("startup log is not an owner-controlled regular single-link file");
    }
}

function normalizeTrustedSystemAlias(requested: string): string {
    if (process.platform !== "darwin") return requested;
    for (const [alias, target] of MACOS_SYSTEM_ALIASES) {
        if (requested !== alias && !requested.startsWith(`${alias}${path.sep}`)) continue;
        const aliasStats = fs.lstatSync(alias, { bigint: true });
        if (!aliasStats.isSymbolicLink()) return requested;
        const targetStats = fs.lstatSync(target, { bigint: true });
        const resolvedTarget = path.resolve(path.dirname(alias), fs.readlinkSync(alias));
        if (
            aliasStats.uid !== BigInt(0) ||
            resolvedTarget !== target ||
            !targetStats.isDirectory() ||
            targetStats.isSymbolicLink() ||
            targetStats.uid !== BigInt(0)
        ) {
            throw new Error("trusted system directory alias is invalid");
        }
        return `${target}${requested.slice(alias.length)}`;
    }
    return requested;
}

function directoryComponents(directoryPath: string): string[] {
    const root = path.parse(directoryPath).root;
    const relative = path.relative(root, directoryPath);
    if (!relative) return [root];
    const components: string[] = [];
    let current = root;
    for (const segment of relative.split(path.sep)) {
        current = path.join(current, segment);
        components.push(current);
    }
    return components;
}

function assertRealDirectoryPath(directoryPath: string): void {
    for (const component of directoryComponents(directoryPath)) {
        const stats = fs.lstatSync(component, { bigint: true });
        if (!stats.isDirectory() || stats.isSymbolicLink()) {
            throw new Error("startup log path contains a linked or non-directory component");
        }
    }
}

function prepareDirectory(directoryPath: string, uid: bigint): PreparedDirectory {
    const resolved = normalizeTrustedSystemAlias(path.resolve(directoryPath));
    try {
        assertRealDirectoryPath(resolved);
    } catch (error) {
        if (!isErrno(error, "ENOENT")) throw error;
        assertRealDirectoryPath(path.dirname(resolved));
        try {
            fs.mkdirSync(resolved, { mode: DIRECTORY_MODE });
        } catch (mkdirError) {
            if (!isErrno(mkdirError, "EEXIST")) throw mkdirError;
        }
        assertRealDirectoryPath(resolved);
    }

    const before = fs.lstatSync(resolved, { bigint: true });
    assertOwnedDirectory(before, uid);
    const fd = fs.openSync(
        resolved,
        noFollowFlags(fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | fs.constants.O_NONBLOCK)
    );
    try {
        const descriptorStats = fs.fstatSync(fd, { bigint: true });
        const pathnameStats = fs.lstatSync(resolved, { bigint: true });
        assertOwnedDirectory(descriptorStats, uid);
        assertOwnedDirectory(pathnameStats, uid);
        const identity = identityOf(descriptorStats);
        if (!sameIdentity(identity, identityOf(before)) || !sameIdentity(identity, identityOf(pathnameStats))) {
            throw new Error("startup log parent changed identity while opening");
        }
        fs.fchmodSync(fd, DIRECTORY_MODE);
        assertRealDirectoryPath(resolved);
        const finalStats = fs.lstatSync(resolved, { bigint: true });
        assertOwnedDirectory(finalStats, uid);
        if (!sameIdentity(identity, identityOf(finalStats)) || !hasMode(finalStats, DIRECTORY_MODE)) {
            throw new Error("startup log parent changed identity while preparing");
        }
        return { path: resolved, identity };
    } finally {
        fs.closeSync(fd);
    }
}

function verifyDirectory(directory: PreparedDirectory, uid: bigint): void {
    assertRealDirectoryPath(directory.path);
    const fd = fs.openSync(
        directory.path,
        noFollowFlags(fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | fs.constants.O_NONBLOCK)
    );
    try {
        const descriptorStats = fs.fstatSync(fd, { bigint: true });
        const pathnameStats = fs.lstatSync(directory.path, { bigint: true });
        assertOwnedDirectory(descriptorStats, uid);
        assertOwnedDirectory(pathnameStats, uid);
        if (
            !sameIdentity(directory.identity, identityOf(descriptorStats)) ||
            !sameIdentity(directory.identity, identityOf(pathnameStats)) ||
            !hasMode(descriptorStats, DIRECTORY_MODE) ||
            !hasMode(pathnameStats, DIRECTORY_MODE)
        ) {
            throw new Error("startup log parent changed identity");
        }
    } finally {
        fs.closeSync(fd);
    }
}

function logPath(directory: PreparedDirectory): string {
    return path.join(directory.path, STARTUP_ERROR_LOG_FILE);
}

function optionalLogStats(directory: PreparedDirectory): fs.BigIntStats | null {
    try {
        return fs.lstatSync(logPath(directory), { bigint: true });
    } catch (error) {
        if (isErrno(error, "ENOENT")) return null;
        throw error;
    }
}

function verifyOpenedLogFile(
    directory: PreparedDirectory,
    uid: bigint,
    fd: number,
    expected?: PathIdentity
): OpenedLogFile {
    verifyDirectory(directory, uid);
    const descriptorStats = fs.fstatSync(fd, { bigint: true });
    const pathnameStats = fs.lstatSync(logPath(directory), { bigint: true });
    assertOwnedSingleLinkFile(descriptorStats, uid);
    assertOwnedSingleLinkFile(pathnameStats, uid);
    const identity = identityOf(descriptorStats);
    if ((expected && !sameIdentity(expected, identity)) || !sameIdentity(identity, identityOf(pathnameStats))) {
        throw new Error("startup log changed identity while opening");
    }

    fs.fchmodSync(fd, FILE_MODE);
    verifyDirectory(directory, uid);
    const finalDescriptorStats = fs.fstatSync(fd, { bigint: true });
    const finalPathnameStats = fs.lstatSync(logPath(directory), { bigint: true });
    assertOwnedSingleLinkFile(finalDescriptorStats, uid);
    assertOwnedSingleLinkFile(finalPathnameStats, uid);
    if (
        !sameIdentity(identity, identityOf(finalDescriptorStats)) ||
        !sameIdentity(identity, identityOf(finalPathnameStats)) ||
        !hasMode(finalDescriptorStats, FILE_MODE) ||
        !hasMode(finalPathnameStats, FILE_MODE)
    ) {
        throw new Error("startup log changed final pathname identity");
    }
    return { fd, stats: finalDescriptorStats, identity };
}

function openExistingLog(directory: PreparedDirectory, uid: bigint, before: fs.BigIntStats): OpenedLogFile {
    assertOwnedSingleLinkFile(before, uid);
    verifyDirectory(directory, uid);
    const fd = fs.openSync(
        logPath(directory),
        noFollowFlags(fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_NONBLOCK)
    );
    try {
        return verifyOpenedLogFile(directory, uid, fd, identityOf(before));
    } catch (error) {
        fs.closeSync(fd);
        throw error;
    }
}

function openLog(directory: PreparedDirectory, uid: bigint, create: boolean): OpenedLogFile | null {
    const before = optionalLogStats(directory);
    if (before) return openExistingLog(directory, uid, before);
    if (!create) return null;

    verifyDirectory(directory, uid);
    let fd: number;
    try {
        fd = fs.openSync(
            logPath(directory),
            noFollowFlags(
                fs.constants.O_RDWR |
                    fs.constants.O_APPEND |
                    fs.constants.O_NONBLOCK |
                    fs.constants.O_CREAT |
                    fs.constants.O_EXCL
            ),
            FILE_MODE
        );
    } catch (error) {
        if (isErrno(error, "EEXIST")) {
            const raced = optionalLogStats(directory);
            if (!raced) throw error;
            return openExistingLog(directory, uid, raced);
        }
        throw error;
    }
    try {
        return verifyOpenedLogFile(directory, uid, fd);
    } catch (error) {
        fs.closeSync(fd);
        throw error;
    }
}

function readNow(options: StartupErrorLoggerOptions): number {
    const now = (options.now ?? Date.now)();
    if (!Number.isFinite(now)) throw new Error("startup log clock is invalid");
    return now;
}

function isExpired(stats: fs.BigIntStats, now: number): boolean {
    return now - Number(stats.mtimeMs) >= STARTUP_ERROR_LOG_MAX_AGE_MS;
}

function verifyFinalLog(directory: PreparedDirectory, uid: bigint, opened: OpenedLogFile): void {
    let verified = verifyOpenedLogFile(directory, uid, opened.fd, opened.identity);
    if (verified.stats.size > BigInt(STARTUP_ERROR_LOG_MAX_BYTES)) {
        fs.ftruncateSync(opened.fd, 0);
        fs.fsyncSync(opened.fd);
        verified = verifyOpenedLogFile(directory, uid, opened.fd, opened.identity);
        if (verified.stats.size > BigInt(STARTUP_ERROR_LOG_MAX_BYTES)) {
            throw new Error("startup log exceeded its retained-byte limit");
        }
    }
}

function maintainExistingLog(directoryPath: string, options: StartupErrorLoggerOptions): void {
    const uid = currentUid(options);
    const directory = prepareDirectory(directoryPath, uid);
    const opened = openLog(directory, uid, false);
    if (!opened) return;
    try {
        if (opened.stats.size > BigInt(STARTUP_ERROR_LOG_MAX_BYTES) || isExpired(opened.stats, readNow(options))) {
            fs.ftruncateSync(opened.fd, 0);
            fs.fsyncSync(opened.fd);
        }
        verifyFinalLog(directory, uid, opened);
    } finally {
        fs.closeSync(opened.fd);
    }
}

function encodeEntry(message: string, now: number): Buffer {
    if (typeof message !== "string") return Buffer.from(STARTUP_ERROR_LOG_OMISSION_LINE, "utf8");
    const prefix = `[${new Date(now).toISOString()}] `;
    const normalSize = Buffer.byteLength(prefix, "utf8") + Buffer.byteLength(message, "utf8") + 1;
    if (normalSize > STARTUP_ERROR_LOG_MAX_BYTES) {
        return Buffer.from(STARTUP_ERROR_LOG_OMISSION_LINE, "utf8");
    }
    return Buffer.from(`${prefix}${message}\n`, "utf8");
}

function appendEntry(directoryPath: string, message: string, options: StartupErrorLoggerOptions): void {
    const now = readNow(options);
    const entry = encodeEntry(message, now);
    const uid = currentUid(options);
    const directory = prepareDirectory(directoryPath, uid);
    const opened = openLog(directory, uid, true);
    if (!opened) throw new Error("startup log could not be opened");
    try {
        if (isExpired(opened.stats, now) || opened.stats.size > BigInt(STARTUP_ERROR_LOG_MAX_BYTES - entry.length)) {
            fs.ftruncateSync(opened.fd, 0);
        }
        fs.writeFileSync(opened.fd, entry);
        fs.fsyncSync(opened.fd);
        verifyFinalLog(directory, uid, opened);
    } finally {
        fs.closeSync(opened.fd);
    }
}

/**
 * Prepare the bounded startup log immediately, then return a synchronous last-resort writer.
 * Every filesystem/clock/ownership failure is contained so logging can never replace the fatal
 * condition the shell is already handling.
 */
export function createStartupErrorLogger(
    directoryPath: string,
    options: StartupErrorLoggerOptions = {}
): (message: string) => void {
    try {
        maintainExistingLog(directoryPath, options);
    } catch {
        // Last-resort logging is best effort; an unsafe/unavailable target is left untouched.
    }
    return message => {
        try {
            appendEntry(directoryPath, message, options);
        } catch {
            // Preserve the original startup/fatal path; never throw from its final log sink.
        }
    };
}
