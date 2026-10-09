import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { constants as fsConstants, type BigIntStats, type Dir, type Dirent } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { MESSAGE_PART_INDEX_MAX, success, failure, ResponseMessage } from "@bluebubbles/protocol";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import {
    IdempotencyCacheError,
    IdempotencyOutcomeUnknownError,
    type IdempotencyCache,
    type IdempotencyLease
} from "../messaging/IdempotencyCache";
import {
    messageDispatchMayHaveOccurred,
    type AttachmentStager,
    type AttachmentStagingLease,
    type MessageSender,
    type SendResult
} from "../messaging/MessageSender";
import { idempotencyFingerprint } from "../messaging/idempotencyFingerprint";
import {
    createMessagingGateway,
    type MessagingStagedAttachmentAdmission,
    type MessagingStagedRcsDispatchAttempt
} from "../messaging/MessagingGateway";
import { isRcsMediaPreparationTimeout, type RcsSender } from "../rcs/RcsSender";
import {
    RCS_CLIENT_ATTEMPT_GENERATION_MAX,
    RCS_SEND_ATTEMPT_REPLAY_TTL_MS,
    RCS_TEMP_GUID_MAX_BYTES
} from "../rcs/rcsAttemptCorrelation";
import { isRcsChatGuid } from "../rcs/rcsMapping";
import { IMESSAGE_ATTACHMENT_UPLOAD_MAX_BYTES } from "../private-api/IMessageAttachmentUploader";
import { authenticateFastifyRequest, rejectFastifyAuth } from "./fastifyAdapter";
import { createInternalErrorEnvelope, type AuthConfig } from "./execute";

function logSafely(invoke: () => void): void {
    try {
        invoke();
    } catch {
        // Diagnostics must never control upload, cleanup, or background-work lifecycles.
    }
}

/**
 * Remove staging subdirs older than `maxAgeMs`. Pre-retirement iMessage handoffs could outlive the
 * HTTP response while imagent copied the file to MMCS, so deferred state is swept conservatively.
 */
export async function sweepOldStagingDirs(
    dir: string,
    prefix: "gator-upload-" | "gator-icon-",
    maxAgeMs: number,
    onRemoved?: (path: string) => Promise<void> | void,
    removePath: (path: string) => Promise<void> = defaultRemoveStagingPath,
    maxEntries = DEFAULT_STAGING_SWEEP_BATCH_SIZE
): Promise<{ removed: number; failed: number }> {
    const root = await prepareSecureStagingRoot(dir);
    let directory: Dir;
    try {
        directory = await fs.opendir(root.path, { bufferSize: 1 });
    } catch (error) {
        return { removed: 0, failed: isErrno(error, "ENOENT") ? 0 : 1 };
    }
    const now = Date.now();
    let removed = 0;
    let failed = 0;
    let removalLimit: number;
    try {
        removalLimit = positiveSafeInteger(maxEntries, "maxEntries");
    } catch (error) {
        await directory.close().catch(() => {});
        throw error;
    }
    const removalCandidates: SecureStagingDirectory[] = [];
    let enumerationFailed = false;
    // Inspect every owned candidate so young or malformed names at the front cannot permanently
    // hide an old directory. Defer recursive removal until after closing the live directory cursor
    // so deleting entries cannot make iteration skip a later candidate.
    while (true) {
        let entry: Dirent | null;
        try {
            entry = await directory.read();
        } catch {
            enumerationFailed = true;
            break;
        }
        if (!entry) break;
        const name = entry.name;
        if (!name.startsWith(prefix)) continue;
        const stagingPath = path.join(root.path, name);
        try {
            const stagedDirectory = await inspectSecureStagingDirectory(root, stagingPath);
            if (now - stagedDirectory.mtimeMs <= maxAgeMs) continue;
            if (removalCandidates.length >= removalLimit) break;
            removalCandidates.push(stagedDirectory);
        } catch {
            failed += 1;
        }
    }
    try {
        await directory.close();
    } catch {
        enumerationFailed = true;
    }
    if (enumerationFailed) return { removed: 0, failed: 1 };

    // Recursive removals remain sequential and capped. A failed removal still consumes the slot
    // selected during the scan, matching the existing per-tick attempt budget.
    for (const selectedDirectory of removalCandidates) {
        try {
            const stagedDirectory = await inspectSecureStagingDirectory(
                root,
                selectedDirectory.path,
                selectedDirectory.identity
            );
            // An active upload or retained compatibility handoff can renew the same inode while a scan is
            // still in progress. Recheck age as well as identity before deleting the selection.
            if (now - stagedDirectory.mtimeMs <= maxAgeMs) continue;
            const stagingPath = stagedDirectory.path;
            if (removePath === defaultRemoveStagingPath) {
                await removeSecureStagingDirectory(root, stagedDirectory);
            } else {
                // The injected remover is a deterministic test seam. Identity checks immediately
                // before and after it still fail closed if the path or root is swapped.
                await assertSecureStagingDirectory(root, stagedDirectory);
                await removePath(stagingPath);
                await assertSecureRootIdentity(root);
            }
            await onRemoved?.(stagingPath);
            removed += 1;
        } catch {
            failed += 1;
        }
    }
    return { removed, failed };
}

async function defaultRemoveStagingPath(target: string): Promise<void> {
    await fs.rm(target, { recursive: true, force: true });
}

/**
 * Hard per-file cap for RCS media, matching Google's ~100 MB platform limit. Checked BEFORE the
 * whole-file base64 read: without it an oversized upload was buffered into memory (base64 ≈
 * +33%) only to die at the sidecar's JSON body cap with an opaque "invalid JSON body" → 500 —
 * and a multi-GB video (the multipart limit is 2 GiB, sized for iMessage) was an OOM risk.
 * A clean 413 tells the client this is permanent: retrying the same file cannot succeed.
 */
export const RCS_MEDIA_MAX_BYTES = 100 * 1024 * 1024;

/** Keep the streamed attachment text contract aligned with the mobile client's byte budget. */
export const ATTACHMENT_TEXT_MAX_UTF8_BYTES = 65_536;
/** Reply identifiers are opaque, but still need a finite multipart-field allocation. */
export const ATTACHMENT_REPLY_GUID_MAX_UTF8_BYTES = 1_024;
/** One extra byte lets the route distinguish an exact-limit value from an oversized one. */
const MULTIPART_FIELD_MAX_BYTES = ATTACHMENT_TEXT_MAX_UTF8_BYTES + 1;

/** Background RCS relays are independent of body receipt, so they need their own bounded budget. */
export const DEFAULT_RCS_MEDIA_DISPATCH_CONCURRENCY = 1;
/** Charge the encoded payload held by bbd/Undici; one maximum-sized RCS file fits exactly. */
export const DEFAULT_RCS_MEDIA_DISPATCH_MAX_ENCODED_BYTES = 4 * Math.ceil(RCS_MEDIA_MAX_BYTES / 3);

/** Default wall-clock budget for receiving and staging one multipart upload. */
const DEFAULT_UPLOAD_TIMEOUT_MS = 30 * 60 * 1000;
const MIN_STAGING_SWEEP_AGE_MS = 15 * 60 * 1000;
const STAGING_SWEEP_SAFETY_MS = 5 * 60 * 1000;

/** Maximum aggregate bytes reserved by every daemon process sharing the staging directory. */
export const DEFAULT_STAGING_QUOTA_BYTES = 4 * 1024 * 1024 * 1024;
/** Always leave at least 1 GiB available on the filesystem that owns the staging directory. */
export const DEFAULT_MIN_STAGING_FREE_BYTES = 1 * 1024 * 1024 * 1024;
/** Bound zero-byte/pathless objects as well as bytes; avoids inode and directory exhaustion. */
export const DEFAULT_STAGING_MAX_OBJECTS = 512;
/** Unknown-length uploads reserve ahead in small windows instead of buffering the request. */
const DEFAULT_STAGING_RESERVATION_CHUNK_BYTES = 8 * 1024 * 1024;
/** Retry orphan cleanup even when no later upload arrives. */
export const DEFAULT_STAGING_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
/** One cleanup tick/request handles a finite number of directories without parallel rm fan-out. */
export const DEFAULT_STAGING_SWEEP_BATCH_SIZE = 64;
/** Coordination waits fail closed instead of allowing an upload request to hang indefinitely. */
const DEFAULT_STAGING_LOCK_TIMEOUT_MS = 5_000;
/** Filesystem capacity probes are also bounded while the kernel capacity lock is held. */
const DEFAULT_STAGING_CHECK_TIMEOUT_MS = 5_000;
/** Longer than the maximum body deadline plus its sweep safety margin. */
const DEFAULT_STAGING_RESERVATION_STALE_MS =
    DEFAULT_UPLOAD_TIMEOUT_MS + STAGING_SWEEP_SAFETY_MS + DEFAULT_STAGING_SWEEP_INTERVAL_MS;

export const STAGING_COORDINATION_DIRECTORY = ".gator-staging-reservations";
export const STAGING_CAPACITY_LOCK_FILE = "capacity.lock";
const RESERVATION_FILE_RE =
    /^reservation-([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.json$/i;
const SLOT_FILE_RE = /^slot-([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.json$/i;
const LOCK_AUXILIARY_FILE_RE =
    /^candidate-([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.lock$/i;
const LOCKF_PATH = "/usr/bin/lockf";
// Darwin's O_NOFOLLOW_ANY rejects symlinks in every path component. Node 24 exposes O_NOFOLLOW
// but not this macOS SDK flag, so use the documented numeric value on Darwin only.
const MACOS_O_NOFOLLOW_ANY = 0x20000000;
const PRIVATE_JSON_MAX_BYTES = 64 * 1024;
/** Fixed wire values: a thrown subclass may replace its own public-looking fields at runtime. */
const IDEMPOTENCY_OUTCOME_UNKNOWN_TYPE = "idempotency_outcome_unknown";
const IDEMPOTENCY_OUTCOME_UNKNOWN_MESSAGE =
    "the original send outcome is unknown; the same idempotency key was not dispatched again";

export function stagingSweepAgeMsForUploadTimeout(uploadTimeoutMs: number): number {
    const safeTimeout =
        Number.isFinite(uploadTimeoutMs) && uploadTimeoutMs > 0 ? uploadTimeoutMs : DEFAULT_UPLOAD_TIMEOUT_MS;
    return Math.max(MIN_STAGING_SWEEP_AGE_MS, safeTimeout + STAGING_SWEEP_SAFETY_MS);
}

export type StagingDiskAvailableBytes = (directory: string) => Promise<number>;

export interface UploadConcurrencyGateOptions {
    maxConcurrent?: number;
    maxReservedBytes?: number;
    maxStagingObjects?: number;
    minFreeBytes?: number;
    reservationChunkBytes?: number;
    /** Injectable `statfs` seam for deterministic low-space tests. */
    statDiskAvailableBytes?: StagingDiskAvailableBytes;
    /** Test seams; production uses bounded conservative defaults. */
    capacityLockTimeoutMs?: number;
    stagingCheckTimeoutMs?: number;
    staleReservationMs?: number;
}

export type UploadStagingErrorType =
    | "staging_request_too_large"
    | "staging_quota_exceeded"
    | "staging_object_limit"
    | "staging_space_low"
    | "staging_check_failed";

export class UploadStagingError extends Error {
    readonly status: 413 | 503;
    readonly retryable: boolean;

    constructor(
        readonly type: UploadStagingErrorType,
        message: string,
        cause?: unknown
    ) {
        super(message, { cause });
        this.name = "UploadStagingError";
        this.status = type === "staging_request_too_large" ? 413 : 503;
        this.retryable = this.status === 503;
    }
}

export class UploadFileSizeLimitError extends Error {
    constructor(readonly maxBytes: number) {
        super(`upload exceeds the configured ${maxBytes}-byte file limit`);
        this.name = "UploadFileSizeLimitError";
    }
}

export class MalformedMultipartError extends Error {
    constructor() {
        super("malformed multipart/form-data body");
        this.name = "MalformedMultipartError";
    }
}

export class UploadFilenameError extends Error {
    constructor() {
        super("upload filename is invalid");
        this.name = "UploadFilenameError";
    }
}

const MULTIPART_BOUNDARY_RE = /^[0-9A-Za-z'()+_,\-./:=?](?:[0-9A-Za-z'()+_,\-./:=? ]{0,68}[0-9A-Za-z'()+_,\-./:=?])?$/;
const MAX_UPLOAD_FILENAME_BYTES = 255;

function multipartBoundary(header: string | string[] | undefined): string {
    if (typeof header !== "string") throw new MalformedMultipartError();
    const segments: string[] = [];
    let start = 0;
    let quoted = false;
    let escaped = false;
    for (let index = 0; index < header.length; index += 1) {
        const character = header[index]!;
        if (escaped) {
            escaped = false;
            continue;
        }
        if (quoted && character === "\\") {
            escaped = true;
        } else if (character === '"') {
            quoted = !quoted;
        } else if (!quoted && character === ";") {
            segments.push(header.slice(start, index));
            start = index + 1;
        }
    }
    if (quoted || escaped) throw new MalformedMultipartError();
    segments.push(header.slice(start));
    if (segments.shift()?.trim().toLowerCase() !== "multipart/form-data") {
        throw new MalformedMultipartError();
    }

    let boundary: string | undefined;
    for (const segment of segments) {
        const separator = segment.indexOf("=");
        if (separator < 0) continue;
        const name = segment.slice(0, separator).trim().toLowerCase();
        if (name !== "boundary") continue;
        if (boundary !== undefined) throw new MalformedMultipartError();
        const rawValue = segment.slice(separator + 1).trim();
        if (rawValue.startsWith('"')) {
            if (rawValue.length < 2 || !rawValue.endsWith('"')) throw new MalformedMultipartError();
            let decoded = "";
            for (let index = 1; index < rawValue.length - 1; index += 1) {
                const character = rawValue[index]!;
                if (character === "\\") {
                    index += 1;
                    if (index >= rawValue.length - 1) throw new MalformedMultipartError();
                    decoded += rawValue[index]!;
                } else if (character === '"') {
                    throw new MalformedMultipartError();
                } else {
                    decoded += character;
                }
            }
            boundary = decoded;
        } else {
            boundary = rawValue;
        }
    }
    if (!boundary || !MULTIPART_BOUNDARY_RE.test(boundary)) throw new MalformedMultipartError();
    return boundary;
}

export interface MultipartClosingBoundaryTracker {
    assertComplete(): void;
    stop(): void;
}

/** Detect the closing delimiter that @fastify/multipart currently hides on unexpected EOF. */
export function trackMultipartClosingBoundary(
    source: Readable,
    contentType: string | string[] | undefined
): MultipartClosingBoundaryTracker {
    const boundary = multipartBoundary(contentType);
    const marker = Buffer.from(`\r\n--${boundary}--`, "ascii");
    const suffixLimit = marker.length - 1;
    let suffix = Buffer.alloc(0);
    let found = false;
    const onData = (value: Buffer | string): void => {
        if (found) return;
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
        if (chunk.indexOf(marker) >= 0) {
            found = true;
            suffix = Buffer.alloc(0);
            return;
        }
        if (suffix.length > 0) {
            const prefix = chunk.subarray(0, Math.min(chunk.length, suffixLimit));
            if (Buffer.concat([suffix, prefix]).indexOf(marker) >= 0) {
                found = true;
                suffix = Buffer.alloc(0);
                return;
            }
        }
        if (chunk.length >= suffixLimit) {
            suffix = Buffer.from(chunk.subarray(chunk.length - suffixLimit));
        } else {
            const combined = Buffer.concat([suffix, chunk]);
            suffix = Buffer.from(combined.subarray(Math.max(0, combined.length - suffixLimit)));
        }
    };
    source.on("data", onData);
    return {
        assertComplete(): void {
            if (!found) throw new MalformedMultipartError();
        },
        stop(): void {
            source.off("data", onData);
            suffix = Buffer.alloc(0);
        }
    };
}

export function safeUploadFilename(value: string | undefined, fallback: string): string {
    const candidate = value === undefined || value.length === 0 ? fallback : value;
    if (candidate.includes("\0")) throw new UploadFilenameError();
    const basename = path.basename(candidate);
    if (
        basename.length === 0 ||
        basename === "." ||
        basename === ".." ||
        Buffer.byteLength(basename, "utf8") > MAX_UPLOAD_FILENAME_BYTES
    ) {
        throw new UploadFilenameError();
    }
    return basename;
}

export interface UploadStagingReservation {
    readonly reservedBytes: number;
    readonly writtenBytes: number;
    readonly deferred: boolean;
    prepareWrite(byteLength: number): Promise<void>;
    noteWritten(byteLength: number): void;
    /** Associate the reservation with the exact, prefix-validated staging directory before writing. */
    setStagingPath(stagingPath: string): Promise<void>;
    /** Persist legacy async iMessage ownership before entering compatibility dispatch. */
    markDeferred(): Promise<void>;
    finish(): Promise<void>;
    release(): Promise<void>;
}

async function statDiskAvailableBytes(directory: string): Promise<number> {
    const stats = await fs.statfs(directory);
    const available = BigInt(stats.bavail) * BigInt(stats.bsize);
    return available > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(available);
}

function positiveSafeInteger(value: number, name: string): number {
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive safe integer`);
    return value;
}

function nonNegativeSafeInteger(value: number, name: string): number {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative safe integer`);
    return value;
}

function boundedUploadLogCount(value: number): string {
    if (!Number.isSafeInteger(value) || value < 0) return "unknown";
    return value > 999 ? "999+" : String(value);
}

function isErrno(error: unknown, code: string): boolean {
    return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error(message)), timeoutMs);
                timer.unref();
            })
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

export interface StagingPathIdentity {
    readonly dev: string;
    readonly ino: string;
}

export interface SecureStagingRoot {
    readonly path: string;
    readonly identity: StagingPathIdentity;
}

export interface SecureStagingDirectory {
    readonly path: string;
    readonly identity: StagingPathIdentity;
    readonly mtimeMs: number;
    readonly bytes: number;
}

export interface StagedUploadFile extends StagingPathIdentity {
    readonly size: number;
    readonly mtimeNs: string;
    readonly ctimeNs: string;
    /** Present when the default streaming writer observed every byte in order. */
    readonly sha256?: string;
}

function noFollowFlags(flags: number): number {
    if (typeof fsConstants.O_NOFOLLOW !== "number") {
        throw new Error("O_NOFOLLOW is required for secure upload staging");
    }
    // Darwin rejects combining O_NOFOLLOW with O_NOFOLLOW_ANY (EINVAL). The latter is strictly
    // stronger and covers the final component as well; other platforms retain ordinary NOFOLLOW.
    return flags | (process.platform === "darwin" ? MACOS_O_NOFOLLOW_ANY : fsConstants.O_NOFOLLOW);
}

function identityOf(stats: { dev: bigint | number; ino: bigint | number }): StagingPathIdentity {
    return { dev: String(stats.dev), ino: String(stats.ino) };
}

function sameIdentity(a: StagingPathIdentity, b: StagingPathIdentity): boolean {
    return a.dev === b.dev && a.ino === b.ino;
}

function assertExpectedOwner(stats: { uid: bigint | number }, description: string): void {
    const currentUid = process.getuid?.();
    if (currentUid !== undefined && String(stats.uid) !== String(currentUid)) {
        throw new Error(`${description} has an unexpected owner`);
    }
}

async function openVerifiedDirectory(
    directoryPath: string,
    expected?: StagingPathIdentity,
    description = "upload staging directory"
): Promise<{ handle: Awaited<ReturnType<typeof fs.open>>; identity: StagingPathIdentity; mtimeMs: number }> {
    const handle = await fs.open(directoryPath, noFollowFlags(fsConstants.O_RDONLY | fsConstants.O_DIRECTORY));
    try {
        const [descriptorStats, pathStats] = await Promise.all([
            handle.stat({ bigint: true }),
            fs.lstat(directoryPath, { bigint: true })
        ]);
        if (!descriptorStats.isDirectory() || !pathStats.isDirectory() || pathStats.isSymbolicLink()) {
            throw new Error(`${description} is not a real directory`);
        }
        assertExpectedOwner(descriptorStats, description);
        const descriptorIdentity = identityOf(descriptorStats);
        if (!sameIdentity(descriptorIdentity, identityOf(pathStats))) {
            throw new Error(`${description} changed identity while it was opened`);
        }
        if (expected && !sameIdentity(descriptorIdentity, expected)) {
            throw new Error(`${description} changed identity`);
        }
        return { handle, identity: descriptorIdentity, mtimeMs: Number(descriptorStats.mtimeMs) };
    } catch (error) {
        await handle.close().catch(() => {});
        throw error;
    }
}

interface DirectoryEntrySnapshot {
    readonly name: string;
    readonly isFile: boolean;
    readonly isDirectory: boolean;
    readonly isSymbolicLink: boolean;
}

async function snapshotMatchingDirectoryEntries(
    directoryPath: string,
    expected: StagingPathIdentity | undefined,
    description: string,
    matches: (name: string) => boolean
): Promise<DirectoryEntrySnapshot[]> {
    const opened = await openVerifiedDirectory(directoryPath, expected, description);
    const entries: DirectoryEntrySnapshot[] = [];
    let directory: Dir | undefined;
    let primaryFailure: unknown;
    let primaryFailed = false;
    try {
        directory = await fs.opendir(directoryPath, { bufferSize: 1 });
        while (true) {
            const entry = await directory.read();
            if (!entry) break;
            if (!matches(entry.name)) continue;
            entries.push({
                name: entry.name,
                isFile: entry.isFile(),
                isDirectory: entry.isDirectory(),
                isSymbolicLink: entry.isSymbolicLink()
            });
        }
    } catch (error) {
        primaryFailure = error;
        primaryFailed = true;
    }
    if (directory) {
        try {
            await directory.close();
        } catch (error) {
            if (!primaryFailed) {
                primaryFailure = error;
                primaryFailed = true;
            }
        }
    }
    if (!primaryFailed) {
        let rechecked: Awaited<ReturnType<typeof openVerifiedDirectory>> | undefined;
        try {
            rechecked = await openVerifiedDirectory(directoryPath, opened.identity, description);
        } catch (error) {
            primaryFailure = error;
            primaryFailed = true;
        }
        if (rechecked) {
            try {
                await rechecked.handle.close();
            } catch (error) {
                if (!primaryFailed) {
                    primaryFailure = error;
                    primaryFailed = true;
                }
            }
        }
    }
    try {
        await opened.handle.close();
    } catch (error) {
        if (!primaryFailed) {
            primaryFailure = error;
            primaryFailed = true;
        }
    }
    if (primaryFailed) throw primaryFailure;
    return entries;
}

/**
 * Resolve accepted parent aliases (notably macOS `/var` -> `/private/var`) once, then use the
 * canonical root for O_NOFOLLOW_ANY operations. The configured final component itself may never
 * be a symlink. Node has no openat(2), so every later path operation brackets itself with these
 * inode checks and fails closed if either the root or child identity changes.
 */
export async function prepareSecureStagingRoot(directory: string): Promise<SecureStagingRoot> {
    const requestedPath = path.resolve(directory);
    await fs.mkdir(requestedPath, { recursive: true });
    const requestedStats = await fs.lstat(requestedPath, { bigint: true });
    if (requestedStats.isSymbolicLink() || !requestedStats.isDirectory()) {
        throw new Error("configured upload staging root is not a real directory");
    }
    assertExpectedOwner(requestedStats, "configured upload staging root");
    const canonicalPath = await fs.realpath(requestedPath);
    const opened = await openVerifiedDirectory(canonicalPath, undefined, "upload staging root");
    try {
        if (!sameIdentity(opened.identity, identityOf(requestedStats))) {
            throw new Error("configured upload staging root changed while it was resolved");
        }
        return { path: canonicalPath, identity: opened.identity };
    } finally {
        await opened.handle.close();
    }
}

export async function assertSecureRootIdentity(root: SecureStagingRoot): Promise<void> {
    const opened = await openVerifiedDirectory(root.path, root.identity, "upload staging root");
    await opened.handle.close();
}

async function prepareCoordinatedStagingRoot(directory: string): Promise<SecureStagingRoot> {
    try {
        return await prepareSecureStagingRoot(directory);
    } catch {
        throw new UploadStagingError("staging_check_failed", "upload staging root is unsafe or unavailable");
    }
}

function safeChildPath(root: SecureStagingRoot, value: string): string {
    const candidate = path.resolve(value);
    if (!candidate.startsWith(`${root.path}${path.sep}`)) {
        throw new Error("staging path is outside the configured staging directory");
    }
    return candidate;
}

async function canonicalizeDirectChildPath(value: string): Promise<string> {
    const resolved = path.resolve(value);
    const parent = await fs.realpath(path.dirname(resolved));
    return path.join(parent, path.basename(resolved));
}

async function inspectStagingContents(directoryPath: string): Promise<number> {
    const directory = await fs.opendir(directoryPath, { bufferSize: 1 });
    let firstEntry: Dirent | null = null;
    let secondEntry: Dirent | null = null;
    let readFailure: unknown;
    let readFailed = false;
    try {
        firstEntry = await directory.read();
        if (firstEntry) secondEntry = await directory.read();
    } catch (error) {
        readFailure = error;
        readFailed = true;
    }
    try {
        await directory.close();
    } catch (error) {
        if (!readFailed) throw error;
    }
    if (readFailed) throw readFailure;

    if (secondEntry) {
        throw new Error("upload staging directory contains an unexpected number of entries");
    }
    if (!firstEntry) return 0;
    if (!firstEntry.isFile() || firstEntry.isSymbolicLink()) {
        throw new Error("upload staging directory contains a nonregular entry");
    }
    const filePath = path.join(directoryPath, firstEntry.name);
    const file = await identifyStagedUploadFile(filePath);
    return file.size;
}

export async function inspectSecureStagingDirectory(
    root: SecureStagingRoot,
    stagingPath: string,
    expected?: StagingPathIdentity
): Promise<SecureStagingDirectory> {
    const safePath = safeChildPath(root, stagingPath);
    await assertSecureRootIdentity(root);
    const opened = await openVerifiedDirectory(safePath, expected, "upload staging subdirectory");
    try {
        const bytes = await inspectStagingContents(safePath);
        const rechecked = await openVerifiedDirectory(safePath, opened.identity, "upload staging subdirectory");
        await rechecked.handle.close();
        await assertSecureRootIdentity(root);
        return { path: safePath, identity: opened.identity, mtimeMs: opened.mtimeMs, bytes };
    } finally {
        await opened.handle.close();
    }
}

export async function assertSecureStagingDirectory(
    root: SecureStagingRoot,
    stagingDirectory: Pick<SecureStagingDirectory, "path" | "identity">
): Promise<void> {
    await assertSecureRootIdentity(root);
    const opened = await openVerifiedDirectory(
        safeChildPath(root, stagingDirectory.path),
        stagingDirectory.identity,
        "upload staging subdirectory"
    );
    await opened.handle.close();
    await assertSecureRootIdentity(root);
}

export async function createSecureStagingDirectory(
    root: SecureStagingRoot,
    prefix: "gator-upload-" | "gator-icon-"
): Promise<SecureStagingDirectory> {
    await assertSecureRootIdentity(root);
    const stagingPath = path.join(root.path, `${prefix}${randomUUID()}`);
    await fs.mkdir(stagingPath, { mode: 0o700 });
    const directory = await inspectSecureStagingDirectory(root, stagingPath);
    await assertSecureRootIdentity(root);
    return directory;
}

export async function removeSecureStagingDirectory(
    root: SecureStagingRoot,
    stagingDirectory: Pick<SecureStagingDirectory, "path" | "identity">
): Promise<void> {
    await inspectSecureStagingDirectory(root, stagingDirectory.path, stagingDirectory.identity);
    await assertSecureStagingDirectory(root, stagingDirectory);
    await fs.rm(stagingDirectory.path, { recursive: true, force: true });
    await assertSecureRootIdentity(root);
}

export async function touchSecureStagingDirectory(
    root: SecureStagingRoot,
    stagingDirectory: Pick<SecureStagingDirectory, "path" | "identity">,
    when: Date
): Promise<void> {
    await assertSecureRootIdentity(root);
    const opened = await openVerifiedDirectory(stagingDirectory.path, stagingDirectory.identity);
    try {
        await opened.handle.utimes(when, when);
        const after = identityOf(await opened.handle.stat({ bigint: true }));
        if (!sameIdentity(after, stagingDirectory.identity)) throw new Error("staging directory changed identity");
    } finally {
        await opened.handle.close();
    }
    await assertSecureRootIdentity(root);
}

interface StagingOwnerRecord {
    version: 1;
    ownerId: string;
    pid: number;
    createdAt: number;
}

interface StagingReservationRecord extends StagingOwnerRecord {
    kind: "reservation";
    reservedBytes: number;
    updatedAt: number;
    lifecycle?: "receiving" | "deferred";
    stagingPath?: string;
    stagingIdentity?: StagingPathIdentity;
}

interface StagingSlotRecord extends StagingOwnerRecord {
    kind: "slot";
    updatedAt: number;
}

interface StagingLockFileRecord extends StagingOwnerRecord {
    kind: "capacity-lock-file";
}

function coordinationDirectory(directory: string): string {
    return path.join(directory, STAGING_COORDINATION_DIRECTORY);
}

async function ensureCoordinationDirectory(root: SecureStagingRoot): Promise<string> {
    await assertSecureRootIdentity(root);
    const ledger = coordinationDirectory(root.path);
    try {
        await fs.mkdir(ledger, { mode: 0o700 });
    } catch (error) {
        if (!isErrno(error, "EEXIST")) throw error;
    }
    const opened = await openVerifiedDirectory(ledger, undefined, "upload staging coordination directory");
    try {
        await opened.handle.chmod(0o700);
    } finally {
        await opened.handle.close();
    }
    await assertSecureRootIdentity(root);
    return ledger;
}

async function writeExclusivePrivateFile(filePath: string, contents: string): Promise<void> {
    const handle = await fs.open(
        filePath,
        noFollowFlags(fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL),
        0o600
    );
    try {
        await handle.writeFile(contents, "utf8");
    } finally {
        await handle.close();
    }
}

async function writePrivateJsonAtomically(root: SecureStagingRoot, filePath: string, value: unknown): Promise<void> {
    if (!validOwnerRecord(value)) throw new Error("staging coordination record has an invalid owner");
    const ledgerPath = path.dirname(filePath);
    const ledger = await openVerifiedDirectory(ledgerPath, undefined, "upload staging coordination directory");
    const temporaryPath = path.join(ledgerPath, `candidate-${value.ownerId}.lock`);
    try {
        await assertSecureRootIdentity(root);
        try {
            await writeExclusivePrivateFile(temporaryPath, JSON.stringify(value));
        } catch (error) {
            if (!isErrno(error, "EEXIST")) throw error;
            const existing = await readJson(temporaryPath);
            if (!validOwnerRecord(existing) || existing.ownerId !== value.ownerId) throw error;
            await fs.rm(temporaryPath, { force: true });
            await writeExclusivePrivateFile(temporaryPath, JSON.stringify(value));
        }
        const recheckedLedger = await openVerifiedDirectory(
            ledgerPath,
            ledger.identity,
            "upload staging coordination directory"
        );
        await recheckedLedger.handle.close();
        await fs.rename(temporaryPath, filePath);
        await assertSecureRootIdentity(root);
    } finally {
        await ledger.handle.close();
        await fs.rm(temporaryPath, { force: true }).catch(() => {});
    }
}

const isUnknownRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object";

function validOwnerRecord(value: unknown): value is StagingOwnerRecord & Record<string, unknown> {
    if (!isUnknownRecord(value)) return false;
    const record = value;
    return (
        record.version === 1 &&
        typeof record.ownerId === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(record.ownerId) &&
        Number.isSafeInteger(record.pid) &&
        Number(record.pid) > 0 &&
        Number.isSafeInteger(record.createdAt) &&
        Number(record.createdAt) >= 0
    );
}

function safeStagingPath(directory: string, value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const base = path.resolve(directory);
    const candidate = path.resolve(value);
    if (path.dirname(candidate) !== base) return undefined;
    const name = path.basename(candidate);
    if (!name.startsWith("gator-upload-") && !name.startsWith("gator-icon-")) return undefined;
    return candidate;
}

function validReservationRecord(directory: string, value: unknown): value is StagingReservationRecord {
    if (!validOwnerRecord(value)) return false;
    const record = value;
    if (
        record.kind !== "reservation" ||
        !Number.isSafeInteger(record.reservedBytes) ||
        Number(record.reservedBytes) < 0 ||
        !Number.isSafeInteger(record.updatedAt) ||
        Number(record.updatedAt) < 0
    ) {
        return false;
    }
    if (record.lifecycle !== undefined && record.lifecycle !== "receiving" && record.lifecycle !== "deferred") {
        return false;
    }
    if (record.stagingIdentity !== undefined && !validPathIdentity(record.stagingIdentity)) return false;
    return record.stagingPath === undefined || safeStagingPath(directory, record.stagingPath) !== undefined;
}

function validPathIdentity(value: unknown): value is StagingPathIdentity {
    if (!isUnknownRecord(value)) return false;
    const identity = value;
    return /^\d+$/.test(String(identity.dev)) && /^\d+$/.test(String(identity.ino));
}

function validSlotRecord(value: unknown): value is StagingSlotRecord {
    if (!validOwnerRecord(value)) return false;
    const record = value;
    return record.kind === "slot" && Number.isSafeInteger(record.updatedAt) && Number(record.updatedAt) >= 0;
}

function validLockFileRecord(value: unknown): value is StagingLockFileRecord {
    if (!validOwnerRecord(value)) return false;
    return value.kind === "capacity-lock-file";
}

function fingerprintOf(stats: BigIntStats): StagedUploadFile {
    const size = Number(stats.size);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("staging file has an invalid size");
    return {
        ...identityOf(stats),
        size,
        mtimeNs: String(stats.mtimeNs),
        ctimeNs: String(stats.ctimeNs)
    };
}

function sameFingerprint(a: StagedUploadFile, b: StagedUploadFile): boolean {
    return sameIdentity(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function openVerifiedRegularFile(
    filePath: string,
    expected?: StagingPathIdentity,
    description = "upload staging file",
    accessFlags = fsConstants.O_RDONLY
): Promise<{
    handle: Awaited<ReturnType<typeof fs.open>>;
    file: StagedUploadFile;
    mode: number;
}> {
    if (typeof fsConstants.O_NONBLOCK !== "number") {
        throw new Error("O_NONBLOCK is required for secure upload staging");
    }
    const handle = await fs.open(filePath, noFollowFlags(accessFlags | fsConstants.O_NONBLOCK));
    return await verifyOpenedRegularFile(handle, filePath, expected, description);
}

async function verifyOpenedRegularFile(
    handle: Awaited<ReturnType<typeof fs.open>>,
    filePath: string,
    expected?: StagingPathIdentity,
    description = "upload staging file"
): Promise<{
    handle: Awaited<ReturnType<typeof fs.open>>;
    file: StagedUploadFile;
    mode: number;
}> {
    try {
        const [descriptorStats, pathStats] = await Promise.all([
            handle.stat({ bigint: true }),
            fs.lstat(filePath, { bigint: true })
        ]);
        if (!descriptorStats.isFile() || !pathStats.isFile() || pathStats.isSymbolicLink()) {
            throw new Error(`${description} is not a regular file`);
        }
        assertExpectedOwner(descriptorStats, description);
        const file = fingerprintOf(descriptorStats);
        if (!sameIdentity(file, identityOf(pathStats))) {
            throw new Error(`${description} changed identity while it was opened`);
        }
        if (expected && !sameIdentity(file, expected)) throw new Error(`${description} changed identity`);
        if (descriptorStats.nlink !== 1n) throw new Error(`${description} has an unexpected link count`);
        return { handle, file, mode: Number(descriptorStats.mode) };
    } catch (error) {
        await handle.close().catch(() => {});
        throw error;
    }
}

export async function identifyStagedUploadFile(
    filePath: string,
    expected?: StagingPathIdentity
): Promise<StagedUploadFile> {
    const opened = await openVerifiedRegularFile(filePath, expected);
    await opened.handle.close();
    return opened.file;
}

async function readPinnedFileBounded(
    opened: { handle: Awaited<ReturnType<typeof fs.open>>; file: StagedUploadFile },
    maxBytes: number,
    signal?: AbortSignal
): Promise<Buffer> {
    if (signal?.aborted) throw abortReason(signal);
    nonNegativeSafeInteger(maxBytes, "maxBytes");
    if (opened.file.size > maxBytes) throw new UploadFileSizeLimitError(maxBytes);
    // Allocate only the observed size plus one byte. The extra byte detects same-inode growth after
    // fstat without reserving 100 MiB for every tiny RCS upload.
    const capacity = Math.min(maxBytes + 1, opened.file.size + 1);
    const bytes = Buffer.allocUnsafe(capacity);
    let offset = 0;
    while (offset < capacity) {
        if (signal?.aborted) throw abortReason(signal);
        const result = await opened.handle.read(bytes, offset, capacity - offset, offset);
        if (signal?.aborted) throw abortReason(signal);
        if (result.bytesRead === 0) break;
        offset += result.bytesRead;
    }
    const after = fingerprintOf(await opened.handle.stat({ bigint: true }));
    if (offset !== opened.file.size || !sameFingerprint(after, opened.file)) {
        throw new Error("upload staging file changed while it was read");
    }
    return bytes.subarray(0, offset);
}

export async function readStagedUploadFile(
    root: SecureStagingRoot,
    stagingDirectory: Pick<SecureStagingDirectory, "path" | "identity">,
    filePath: string,
    expectedFile: StagingPathIdentity,
    maxBytes: number,
    signal?: AbortSignal
): Promise<Buffer> {
    if (signal?.aborted) throw abortReason(signal);
    await assertSecureStagingDirectory(root, stagingDirectory);
    if (signal?.aborted) throw abortReason(signal);
    const safeFilePath = safeChildPath(root, filePath);
    if (path.dirname(safeFilePath) !== stagingDirectory.path) {
        throw new Error("staging file is outside its verified upload directory");
    }
    const opened = await openVerifiedRegularFile(safeFilePath, expectedFile);
    try {
        if (signal?.aborted) throw abortReason(signal);
        const bytes = await readPinnedFileBounded(opened, maxBytes, signal);
        if (signal?.aborted) throw abortReason(signal);
        const pathStats = await fs.lstat(safeFilePath, { bigint: true });
        if (signal?.aborted) throw abortReason(signal);
        if (!sameIdentity(opened.file, identityOf(pathStats))) {
            throw new Error("upload staging file changed identity after it was read");
        }
        await assertSecureStagingDirectory(root, stagingDirectory);
        if (signal?.aborted) throw abortReason(signal);
        return bytes;
    } finally {
        await opened.handle.close();
    }
}

export async function renameStagedUploadFile(
    root: SecureStagingRoot,
    stagingDirectory: Pick<SecureStagingDirectory, "path" | "identity">,
    sourcePath: string,
    destinationPath: string,
    expectedFile: StagingPathIdentity
): Promise<StagedUploadFile> {
    const safeSource = safeChildPath(root, sourcePath);
    const safeDestination = safeChildPath(root, destinationPath);
    if (path.dirname(safeSource) !== stagingDirectory.path || path.dirname(safeDestination) !== stagingDirectory.path) {
        throw new Error("staging rename left its verified upload directory");
    }
    await assertSecureStagingDirectory(root, stagingDirectory);
    await identifyStagedUploadFile(safeSource, expectedFile);
    await fs.rename(safeSource, safeDestination);
    const renamed = await identifyStagedUploadFile(safeDestination, expectedFile);
    await assertSecureStagingDirectory(root, stagingDirectory);
    return renamed;
}

class CoordinationRecordMissingError extends Error {
    readonly code = "ENOENT";

    constructor() {
        super("staging coordination record disappeared before it could be opened");
        this.name = "CoordinationRecordMissingError";
    }
}

class CoordinationRecordReleasedError extends Error {
    readonly code = "ENOENT";

    constructor() {
        super("staging coordination record was released while it was open");
        this.name = "CoordinationRecordReleasedError";
    }
}

function assertPrivateCoordinationRecordStats(stats: BigIntStats): void {
    if (!stats.isFile() || stats.isSymbolicLink()) {
        throw new Error("staging coordination record is not a regular file");
    }
    assertExpectedOwner(stats, "staging coordination record");
    if ((stats.mode & 0o077n) !== 0n) {
        throw new Error("staging coordination record is not private");
    }
}

async function releasedCoordinationRecord(
    handle: Awaited<ReturnType<typeof fs.open>>,
    openedIdentity: StagingPathIdentity
): Promise<never> {
    const releasedStats = await handle.stat({ bigint: true });
    assertPrivateCoordinationRecordStats(releasedStats);
    if (!sameIdentity(openedIdentity, identityOf(releasedStats)) || releasedStats.nlink !== 0n) {
        throw new Error("staging coordination record disappeared without a verified release");
    }
    throw new CoordinationRecordReleasedError();
}

async function assertCoordinationRecordStillLinked(
    handle: Awaited<ReturnType<typeof fs.open>>,
    filePath: string,
    openedIdentity: StagingPathIdentity
): Promise<void> {
    const descriptorStats = await handle.stat({ bigint: true });
    assertPrivateCoordinationRecordStats(descriptorStats);
    if (!sameIdentity(openedIdentity, identityOf(descriptorStats))) {
        throw new Error("staging coordination record changed identity while it was read");
    }

    let pathStats: BigIntStats;
    try {
        pathStats = await fs.lstat(filePath, { bigint: true });
    } catch (error) {
        if (isErrno(error, "ENOENT")) {
            await releasedCoordinationRecord(handle, openedIdentity);
        }
        throw error;
    }
    assertPrivateCoordinationRecordStats(pathStats);
    if (pathStats.nlink === 0n && sameIdentity(openedIdentity, identityOf(pathStats))) {
        await releasedCoordinationRecord(handle, openedIdentity);
    }
    if (
        descriptorStats.nlink !== 1n ||
        pathStats.nlink !== 1n ||
        !sameIdentity(openedIdentity, identityOf(pathStats))
    ) {
        throw new Error("staging coordination record changed identity while it was read");
    }
}

async function readJson(filePath: string): Promise<unknown> {
    let handle: Awaited<ReturnType<typeof fs.open>>;
    try {
        if (typeof fsConstants.O_NONBLOCK !== "number") {
            throw new Error("O_NONBLOCK is required for secure upload staging");
        }
        handle = await fs.open(filePath, noFollowFlags(fsConstants.O_RDONLY | fsConstants.O_NONBLOCK));
    } catch (error) {
        if (isErrno(error, "ENOENT")) throw new CoordinationRecordMissingError();
        throw error;
    }

    let primaryFailed = false;
    try {
        try {
            const descriptorStats = await handle.stat({ bigint: true });
            assertPrivateCoordinationRecordStats(descriptorStats);
            const openedIdentity = identityOf(descriptorStats);
            let pathStats: BigIntStats;
            try {
                pathStats = await fs.lstat(filePath, { bigint: true });
            } catch (error) {
                if (isErrno(error, "ENOENT")) {
                    return await releasedCoordinationRecord(handle, openedIdentity);
                }
                throw error;
            }
            assertPrivateCoordinationRecordStats(pathStats);
            if (pathStats.nlink === 0n && sameIdentity(openedIdentity, identityOf(pathStats))) {
                return await releasedCoordinationRecord(handle, openedIdentity);
            }
            if (
                descriptorStats.nlink !== 1n ||
                pathStats.nlink !== 1n ||
                !sameIdentity(openedIdentity, identityOf(pathStats))
            ) {
                throw new Error("staging coordination record changed identity while it was opened");
            }

            const opened = { handle, file: fingerprintOf(descriptorStats), mode: Number(descriptorStats.mode) };
            const bytes = await readPinnedFileBounded(opened, PRIVATE_JSON_MAX_BYTES);
            await assertCoordinationRecordStillLinked(handle, filePath, openedIdentity);
            return JSON.parse(bytes.toString("utf8")) as unknown;
        } catch (error) {
            primaryFailed = true;
            throw error;
        }
    } finally {
        try {
            await handle.close();
        } catch (error) {
            // The close error is primary only when the read did not already fail.
            // eslint-disable-next-line no-unsafe-finally
            if (!primaryFailed) throw error;
        }
    }
}

async function openCapacityLockFile(
    root: SecureStagingRoot,
    ledger: string
): Promise<Awaited<ReturnType<typeof openVerifiedRegularFile>>> {
    const lockPath = path.join(ledger, STAGING_CAPACITY_LOCK_FILE);
    await assertSecureRootIdentity(root);
    const ledgerDirectory = await openVerifiedDirectory(ledger, undefined, "upload staging coordination directory");
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    let opened: Awaited<ReturnType<typeof openVerifiedRegularFile>> | undefined;
    try {
        try {
            // The empty marker is complete the instant O_EXCL creates it. A crash at any later
            // instruction therefore leaves a valid one-link inode that every process can reopen.
            handle = await fs.open(
                lockPath,
                noFollowFlags(fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_EXCL),
                0o600
            );
        } catch (error) {
            if (!isErrno(error, "EEXIST")) throw error;
            handle = await fs.open(lockPath, noFollowFlags(fsConstants.O_RDWR));
        }

        opened = await verifyOpenedRegularFile(handle, lockPath, undefined, "upload staging capacity lock file");
        handle = undefined;
        if ((opened.mode & 0o077) !== 0) {
            throw new Error("upload staging capacity lock file is not private");
        }
        if (opened.file.size !== 0) {
            // Compatibility with the previous JSON-formatted stable lock. New installations use
            // the crash-atomic empty marker, but an existing valid inode must keep its identity.
            const record = JSON.parse(
                (await readPinnedFileBounded(opened, PRIVATE_JSON_MAX_BYTES)).toString("utf8")
            ) as unknown;
            if (!validLockFileRecord(record)) {
                throw new Error("upload staging capacity lock file is invalid");
            }
        }

        const recheckedLedger = await openVerifiedDirectory(
            ledger,
            ledgerDirectory.identity,
            "upload staging coordination directory"
        );
        await recheckedLedger.handle.close();
        await assertSecureRootIdentity(root);
        return opened;
    } catch (error) {
        await opened?.handle.close().catch(() => {});
        await handle?.close().catch(() => {});
        throw error;
    } finally {
        await ledgerDirectory.handle.close();
    }
}

async function runLockfOnDescriptor(fileDescriptor: number, timeoutMs: number): Promise<void> {
    const timeoutSeconds = Math.max(1, Math.ceil(timeoutMs / 1_000));
    const child = spawn(LOCKF_PATH, ["-s", "-t", String(timeoutSeconds), "3"], {
        env: {},
        stdio: ["ignore", "ignore", "ignore", fileDescriptor]
    });
    const exitCode = await new Promise<number | null>((resolve, reject) => {
        const hardTimeout = setTimeout(
            () => {
                child.kill("SIGKILL");
                reject(new UploadStagingError("staging_check_failed", "upload staging capacity lock timed out"));
            },
            timeoutSeconds * 1_000 + 1_000
        );
        hardTimeout.unref();
        child.once("error", error => {
            clearTimeout(hardTimeout);
            reject(error);
        });
        child.once("exit", code => {
            clearTimeout(hardTimeout);
            resolve(code);
        });
    });
    if (exitCode === 0) return;
    if (exitCode === 75) {
        throw new UploadStagingError("staging_check_failed", "upload staging capacity lock timed out");
    }
    throw new Error(`lockf failed with exit code ${exitCode ?? "signal"}`);
}

/**
 * Cross-process mutex backed by macOS's kernel advisory lock. `lockf` locks the inherited open-file
 * description and exits; the lock remains attached to this process's FileHandle until release.
 * A crash closes that descriptor in the kernel, so recovery is atomic and has no stale-path or PID
 * reuse race. The stable `-k`-style file is never renamed or unlinked after initialization.
 */
async function acquireStagingCapacityLock(root: SecureStagingRoot, timeoutMs: number): Promise<() => Promise<void>> {
    const ledger = await ensureCoordinationDirectory(root);
    const opened = await openCapacityLockFile(root, ledger);
    const handle = opened.handle;
    try {
        await assertSecureRootIdentity(root);
        await runLockfOnDescriptor(handle.fd, timeoutMs);
        let released = false;
        return async () => {
            if (released) return;
            released = true;
            await handle.close();
        };
    } catch (error) {
        await handle.close().catch(() => {});
        throw error;
    }
}

function processIsDefinitelyDead(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return false;
    } catch (error) {
        // EPERM means the process exists but cannot be signalled. Any unknown probe failure is
        // treated as alive; only the kernel's explicit ESRCH permits immediate reclamation.
        return isErrno(error, "ESRCH");
    }
}

function reservationLifecycle(record: StagingReservationRecord): "receiving" | "deferred" {
    // Upgrade compatibility: old path-bearing manifests predate explicit lifecycle state and may
    // represent a pre-retirement imagent handoff, so preserve them conservatively as deferred.
    return record.lifecycle ?? (record.stagingPath ? "deferred" : "receiving");
}

interface StagingUsageSnapshot {
    reservations: Array<{ filePath: string; record: StagingReservationRecord; stagedBytes: number }>;
    slots: Array<{ filePath: string; record: StagingSlotRecord }>;
    untrackedStagedBytes: number;
    stagingObjectCount: number;
}

async function readStagingUsage(
    root: SecureStagingRoot,
    staleRecordMs: number,
    now = Date.now()
): Promise<StagingUsageSnapshot> {
    const directory = root.path;
    const ledger = await ensureCoordinationDirectory(root);
    const reservations: StagingUsageSnapshot["reservations"] = [];
    const slots: StagingUsageSnapshot["slots"] = [];
    const ledgerEntries = await snapshotMatchingDirectoryEntries(
        ledger,
        undefined,
        "upload staging coordination directory",
        name => RESERVATION_FILE_RE.test(name) || SLOT_FILE_RE.test(name)
    );
    await assertSecureRootIdentity(root);
    for (const entry of ledgerEntries) {
        const reservationMatch = RESERVATION_FILE_RE.exec(entry.name);
        const slotMatch = SLOT_FILE_RE.exec(entry.name);
        const filePath = path.join(ledger, entry.name);
        if (!entry.isFile) {
            throw new Error(`staging coordination record is not a regular file: ${entry.name}`);
        }
        let record: unknown;
        try {
            record = await readJson(filePath);
        } catch (error) {
            // Release can remove a manifest concurrently because it does not need the capacity
            // lock. Only a pre-open disappearance or a securely-opened private regular file whose
            // link count reached zero is harmless; every live replacement or malformed entry fails.
            if (error instanceof CoordinationRecordMissingError || error instanceof CoordinationRecordReleasedError) {
                continue;
            }
            // The fixed message deliberately does not retain a potentially sensitive filesystem cause.
            // eslint-disable-next-line preserve-caught-error
            throw new Error(`staging coordination record is unreadable: ${entry.name}`);
        }
        if (reservationMatch) {
            if (!validReservationRecord(directory, record) || record.ownerId !== reservationMatch[1]) {
                throw new Error(`staging reservation record is invalid: ${entry.name}`);
            }
            const stagingPath = safeStagingPath(directory, record.stagingPath);
            if (record.lifecycle !== undefined && stagingPath && !record.stagingIdentity) {
                throw new Error(`staging reservation lacks its directory identity: ${entry.name}`);
            }
            let stagedDirectory: SecureStagingDirectory | undefined;
            if (stagingPath) {
                try {
                    stagedDirectory = await inspectSecureStagingDirectory(root, stagingPath, record.stagingIdentity);
                } catch (error) {
                    if (!isErrno(error, "ENOENT")) throw error;
                }
            }
            const stagedBytes = stagedDirectory?.bytes ?? 0;
            if (stagedBytes > record.reservedBytes) {
                throw new Error(`staging reservation undercounts its staged path: ${entry.name}`);
            }
            const pathMissing = stagingPath !== undefined && stagedDirectory === undefined;
            const deadReceivingOwner =
                reservationLifecycle(record) === "receiving" && processIsDefinitelyDead(record.pid);
            if (deadReceivingOwner && stagedDirectory) {
                await removeSecureStagingDirectory(root, stagedDirectory);
            }
            if (pathMissing || deadReceivingOwner || now - record.updatedAt > staleRecordMs) {
                await fs.rm(filePath, { force: true });
                continue;
            }
            reservations.push({ filePath, record, stagedBytes });
            continue;
        }
        if (!slotMatch || !validSlotRecord(record) || record.ownerId !== slotMatch[1]) {
            throw new Error(`staging slot record is invalid: ${entry.name}`);
        }
        if (processIsDefinitelyDead(record.pid) || now - record.updatedAt > staleRecordMs) {
            await fs.rm(filePath, { force: true });
            continue;
        }
        slots.push({ filePath, record });
    }

    const trackedPaths = new Set(
        reservations
            .map(({ record }) => safeStagingPath(directory, record.stagingPath))
            .filter((value): value is string => value !== undefined)
    );
    let untrackedStagedBytes = 0;
    let untrackedStagingObjects = 0;
    const stagingEntries = await snapshotMatchingDirectoryEntries(
        directory,
        root.identity,
        "upload staging root",
        name => name.startsWith("gator-upload-") || name.startsWith("gator-icon-")
    );
    for (const entry of stagingEntries) {
        if (!entry.isDirectory || entry.isSymbolicLink) {
            throw new Error(`owned staging path is not a real directory: ${entry.name}`);
        }
        const stagingPath = path.resolve(directory, entry.name);
        if (trackedPaths.has(stagingPath)) continue;
        let stagedDirectory: SecureStagingDirectory;
        try {
            stagedDirectory = await inspectSecureStagingDirectory(root, stagingPath);
        } catch (error) {
            // Request cleanup does not take the capacity lock. A directory that existed in the
            // root directory snapshot can therefore disappear before its verified inspection. Once
            // it is gone it consumes no staging capacity; every other inspection failure remains
            // a fail-closed coordination error.
            if (isErrno(error, "ENOENT")) continue;
            throw error;
        }
        untrackedStagingObjects += 1;
        untrackedStagedBytes = Math.min(Number.MAX_SAFE_INTEGER, untrackedStagedBytes + stagedDirectory.bytes);
    }
    return {
        reservations,
        slots,
        untrackedStagedBytes,
        stagingObjectCount: reservations.length + untrackedStagingObjects
    };
}

export function base64EncodedByteLength(rawBytes: number): number {
    nonNegativeSafeInteger(rawBytes, "rawBytes");
    const encodedBytes = 4 * Math.ceil(rawBytes / 3);
    if (!Number.isSafeInteger(encodedBytes)) {
        throw new RangeError("base64 encoded byte length must be a safe integer");
    }
    return encodedBytes;
}

export type RcsMediaDispatchErrorType = "rcs_dispatch_too_large" | "rcs_dispatch_busy";

export class RcsMediaDispatchError extends Error {
    readonly status: 413 | 503;
    readonly retryable: boolean;

    constructor(
        readonly type: RcsMediaDispatchErrorType,
        message: string
    ) {
        super(message);
        this.name = "RcsMediaDispatchError";
        this.status = type === "rcs_dispatch_too_large" ? 413 : 503;
        this.retryable = this.status === 503;
    }
}

export interface RcsMediaDispatchGateOptions {
    maxConcurrent?: number;
    maxEncodedBytes?: number;
}

/**
 * Bounds RCS media work that outlives the HTTP request's immediate acknowledgement.
 *
 * The normal upload gate is released once request staging ends so a slow Google relay cannot block
 * iMessage uploads. This separate gate instead owns the encoded in-memory payload until sendMedia
 * settles, including its timeout/failure paths.
 */
export class RcsMediaDispatchGate {
    readonly #maxConcurrent: number;
    readonly #maxEncodedBytes: number;
    #active = 0;
    #reservedEncodedBytes = 0;

    constructor(options: RcsMediaDispatchGateOptions = {}) {
        this.#maxConcurrent = positiveSafeInteger(
            options.maxConcurrent ?? DEFAULT_RCS_MEDIA_DISPATCH_CONCURRENCY,
            "maxConcurrent"
        );
        this.#maxEncodedBytes = positiveSafeInteger(
            options.maxEncodedBytes ?? DEFAULT_RCS_MEDIA_DISPATCH_MAX_ENCODED_BYTES,
            "maxEncodedBytes"
        );
    }

    get active(): number {
        return this.#active;
    }

    get reservedEncodedBytes(): number {
        return this.#reservedEncodedBytes;
    }

    acquire(encodedBytes: number): () => void {
        nonNegativeSafeInteger(encodedBytes, "encodedBytes");
        if (encodedBytes > this.#maxEncodedBytes) {
            throw new RcsMediaDispatchError(
                "rcs_dispatch_too_large",
                "RCS media exceeds the background dispatch byte budget"
            );
        }
        if (this.#active >= this.#maxConcurrent || this.#reservedEncodedBytes > this.#maxEncodedBytes - encodedBytes) {
            throw new RcsMediaDispatchError(
                "rcs_dispatch_busy",
                "RCS media dispatch capacity is temporarily exhausted"
            );
        }

        this.#active += 1;
        this.#reservedEncodedBytes += encodedBytes;
        let released = false;
        return () => {
            if (released) return;
            released = true;
            this.#active -= 1;
            this.#reservedEncodedBytes -= encodedBytes;
        };
    }
}

class UploadTimeoutError extends Error {
    constructor(timeoutMs: number) {
        super(`attachment upload timed out after ${timeoutMs}ms`);
        this.name = "UploadTimeoutError";
    }
}

class UploadAbortedError extends Error {
    constructor() {
        super("attachment upload was aborted by the client");
        this.name = "UploadAbortedError";
    }
}

class MultipartLimitError extends Error {
    readonly code = "BBD_MULTIPART_LIMIT";

    constructor(kind: "files" | "fields") {
        super(`multipart upload exceeds the ${kind} limit`);
        this.name = "MultipartLimitError";
    }
}

class AttachmentRoutingFieldError extends Error {
    constructor(
        readonly type:
            | "chat_guid_required_before_file"
            | "duplicate_chat_guid"
            | "duplicate_attachment_field"
            | "invalid_client_attempt_generation"
            | "invalid_attachment_text"
            | "attachment_text_too_large"
            | "invalid_selected_message_guid"
            | "invalid_part_index"
            | "part_index_requires_selected_message_guid"
            | "rcs_reply_unsupported"
            | "imessage_attachment_caption_unavailable"
            | "attachment_text_subject_conflict"
            | "imessage_attachment_fields_unsupported"
            | "imessage_attachment_type_unsupported"
            | "imessage_voice_mode_invalid"
            | "imessage_voice_type_unsupported"
            | "imessage_retry_key_required"
            | "multipart_field_too_large",
        message: string
    ) {
        super(message);
        this.name = "AttachmentRoutingFieldError";
    }
}

const UNIQUE_ATTACHMENT_FIELDS = new Set([
    "name",
    "subject",
    "text",
    "selectedMessageGuid",
    "partIndex",
    "tempGuid",
    "clientAttemptGeneration",
    "uploadKind"
]);

function isWellFormedBoundedUtf8(value: string, maxBytes: number): boolean {
    return Buffer.byteLength(value, "utf8") <= maxBytes && Buffer.from(value, "utf8").toString("utf8") === value;
}

function parseAttachmentText(value: string | undefined, fieldName = "text"): string | undefined {
    if (value === undefined) return undefined;
    if (value.length === 0) {
        throw new AttachmentRoutingFieldError(
            "invalid_attachment_text",
            `${fieldName} must be non-empty when provided`
        );
    }
    if (isWellFormedBoundedUtf8(value, ATTACHMENT_TEXT_MAX_UTF8_BYTES)) return value;
    throw new AttachmentRoutingFieldError(
        "attachment_text_too_large",
        `${fieldName} must be well-formed UTF-8 up to ${ATTACHMENT_TEXT_MAX_UTF8_BYTES} bytes`
    );
}

function parseSelectedMessageGuid(value: string | undefined): string | undefined {
    if (value === undefined) return undefined;
    if (value.length === 0) {
        throw new AttachmentRoutingFieldError(
            "invalid_selected_message_guid",
            "selectedMessageGuid must be non-empty when provided"
        );
    }
    if (isWellFormedBoundedUtf8(value, ATTACHMENT_REPLY_GUID_MAX_UTF8_BYTES)) return value;
    throw new AttachmentRoutingFieldError(
        "invalid_selected_message_guid",
        `selectedMessageGuid must be well-formed UTF-8 up to ${ATTACHMENT_REPLY_GUID_MAX_UTF8_BYTES} bytes`
    );
}

function parseAttachmentPartIndex(
    value: string | undefined,
    selectedMessageGuid: string | undefined
): number | undefined {
    if (!selectedMessageGuid) {
        if (value !== undefined) {
            throw new AttachmentRoutingFieldError(
                "part_index_requires_selected_message_guid",
                "partIndex requires a non-empty selectedMessageGuid"
            );
        }
        return undefined;
    }
    if (value === undefined) return 0;
    const invalid = () =>
        new AttachmentRoutingFieldError(
            "invalid_part_index",
            `partIndex must be a canonical integer from 0 to ${MESSAGE_PART_INDEX_MAX}`
        );
    if (!/^(0|[1-9][0-9]*)$/.test(value)) throw invalid();
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed > MESSAGE_PART_INDEX_MAX) throw invalid();
    return parsed;
}

function parseClientAttemptGeneration(value: string | undefined): number | undefined {
    if (value === undefined) return undefined;
    const invalid = () =>
        new AttachmentRoutingFieldError(
            "invalid_client_attempt_generation",
            `clientAttemptGeneration must be an integer from 1 to ${RCS_CLIENT_ATTEMPT_GENERATION_MAX}`
        );
    if (!/^[1-9][0-9]{0,9}$/.test(value)) throw invalid();
    const parsed = Number(value);
    if (parsed > RCS_CLIENT_ATTEMPT_GENERATION_MAX) throw invalid();
    return parsed;
}

function parseTempGuid(value: string | undefined): string | undefined {
    if (!value) return undefined;
    if (
        Buffer.byteLength(value, "utf8") <= RCS_TEMP_GUID_MAX_BYTES &&
        Buffer.from(value, "utf8").toString("utf8") === value
    ) {
        return value;
    }
    throw new IdempotencyCacheError(
        "idempotency_key_invalid",
        `tempGuid must be well-formed UTF-8 up to ${RCS_TEMP_GUID_MAX_BYTES} bytes`
    );
}

/** Only the explicitly enabled, narrowly validated formats reach the attachment helper. */
async function assertNarrowIMessageAttachment(
    filePath: string,
    expected: StagedUploadFile,
    name: string,
    fileName: string,
    mimeType: string,
    allowPdf: boolean
): Promise<void> {
    const invalid = () =>
        new AttachmentRoutingFieldError(
            "imessage_attachment_type_unsupported",
            allowPdf
                ? "iMessage attachment upload accepts one JPEG, PNG, or PDF file only"
                : "iMessage attachment upload accepts one JPEG or PNG image only"
        );
    // The helper receives only the staged path; a different display name would be ignored.
    if (name !== fileName) throw invalid();
    const extension = path.extname(name).toLowerCase();
    if (path.extname(fileName).toLowerCase() !== extension) throw invalid();
    const jpeg = (extension === ".jpg" || extension === ".jpeg") && mimeType === "image/jpeg";
    const png = extension === ".png" && mimeType === "image/png";
    const pdf = allowPdf && extension === ".pdf" && mimeType === "application/pdf";
    if (!jpeg && !png && !pdf) throw invalid();
    const opened = await openVerifiedRegularFile(filePath, expected);
    try {
        const signature = Buffer.alloc(8);
        const { bytesRead } = await opened.handle.read(signature, 0, signature.length, 0);
        const valid = jpeg
            ? bytesRead >= 3 && signature[0] === 0xff && signature[1] === 0xd8 && signature[2] === 0xff
            : png
              ? bytesRead >= 8 && signature.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
              : bytesRead >= 8 && /^%PDF-[0-9]\.[0-9]$/.test(signature.toString("ascii"));
        if (!valid) throw invalid();
        if (!sameFingerprint(fingerprintOf(await opened.handle.stat({ bigint: true })), opened.file)) {
            throw new Error("upload staging file changed while checking its signature");
        }
    } finally {
        await opened.handle.close();
    }
}

/** M4A container check, in addition to the route's exact MIME/name and staged-file identity checks. */
async function assertNarrowIMessageVoice(
    filePath: string,
    expected: StagedUploadFile,
    name: string,
    fileName: string,
    mimeType: string
): Promise<void> {
    const invalid = () =>
        new AttachmentRoutingFieldError(
            "imessage_voice_type_unsupported",
            "iMessage voice upload accepts one .m4a audio/mp4 file only"
        );
    if (name !== fileName || path.extname(name).toLowerCase() !== ".m4a" || mimeType !== "audio/mp4") {
        throw invalid();
    }
    const opened = await openVerifiedRegularFile(filePath, expected);
    try {
        const signature = Buffer.alloc(12);
        const { bytesRead } = await opened.handle.read(signature, 0, signature.length, 0);
        if (bytesRead < 12 || signature.readUInt32BE(0) < 12 || signature.toString("ascii", 4, 8) !== "ftyp")
            throw invalid();
        if (!sameFingerprint(fingerprintOf(await opened.handle.stat({ bigint: true })), opened.file)) {
            throw new Error("upload staging file changed while checking its signature");
        }
    } finally {
        await opened.handle.close();
    }
}

interface UploadHttpResponse {
    statusCode: number;
    body: unknown;
    closeConnection?: boolean;
}

const RCS_UNAVAILABLE_UPLOAD_MESSAGE = "The RCS bridge is temporarily unavailable. Try again in a moment.";

function rcsUnavailableUploadResponse(): UploadHttpResponse {
    return {
        statusCode: 503,
        body: failure(503, ResponseMessage.SERVICE_UNAVAILABLE, {
            type: "rcs_unavailable",
            retryable: true,
            message: RCS_UNAVAILABLE_UPLOAD_MESSAGE
        })
    };
}

function rcsBridgeUnavailableUploadResponse(): UploadHttpResponse {
    return {
        statusCode: 503,
        body: failure(503, ResponseMessage.SERVICE_UNAVAILABLE, {
            type: "bridge_unavailable",
            retryable: true,
            message: "the RCS bridge is restarting — retry shortly"
        })
    };
}

function rcsMediaPreparationTimeoutUploadResponse(): UploadHttpResponse {
    return {
        statusCode: 503,
        body: failure(503, ResponseMessage.SERVICE_UNAVAILABLE, {
            type: "media_preparation_timeout",
            retryable: true,
            message: "RCS media preparation timed out before dispatch; delivery was not attempted"
        })
    };
}

const MULTIPART_LIMIT_ERROR_CODES = new Set([
    "BBD_MULTIPART_LIMIT",
    "FST_PARTS_LIMIT",
    "FST_FILES_LIMIT",
    "FST_FIELDS_LIMIT",
    "FST_REQ_FILE_TOO_LARGE"
]);
const MULTIPART_BAD_REQUEST_ERROR_CODES = new Set([
    "FST_PROTO_VIOLATION",
    "FST_INVALID_MULTIPART_CONTENT_TYPE",
    "FST_INVALID_JSON_FIELD_ERROR"
]);

/** Turn parser failures caused by a bad multipart request into stable client-error envelopes. */
function multipartClientError(error: unknown): UploadHttpResponse | undefined {
    const code =
        typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
            ? error.code
            : undefined;
    const message = error instanceof Error ? error.message : String(error);

    if (code && MULTIPART_LIMIT_ERROR_CODES.has(code)) {
        return {
            statusCode: 413,
            closeConnection: true,
            body: failure(413, ResponseMessage.PAYLOAD_TOO_LARGE, {
                type: "multipart_limit",
                retryable: false,
                message
            })
        };
    }

    if (
        (code && MULTIPART_BAD_REQUEST_ERROR_CODES.has(code)) ||
        /unexpected end of (?:form|multipart data)|part terminated early|premature close|malformed (?:multipart|part)|multipart.*boundary not found/i.test(
            message
        )
    ) {
        return {
            statusCode: 400,
            closeConnection: true,
            body: failure(400, ResponseMessage.BAD_REQUEST, {
                type: "malformed_multipart",
                retryable: false,
                message: "malformed multipart/form-data body"
            })
        };
    }

    return undefined;
}

/**
 * Shared concurrency and staging-volume gate for every upload route and public listener.
 *
 * A known Content-Length is reserved before multipart parsing. It is the whole multipart body, not
 * just the file, so it deliberately overestimates disk use until `finish()` shrinks the reservation
 * to bytes actually written. Chunked requests have no trustworthy upfront size; they reserve small
 * windows immediately before each disk write. A filesystem lock serializes each accounting change
 * across daemon processes, while owner manifests preserve claims across a crash until safe stale
 * reconciliation. The free-space calculation also subtracts reserved-but-not-yet-written bytes.
 */
export class UploadConcurrencyGate {
    readonly #maxConcurrent: number;
    readonly #maxReservedBytes: number;
    readonly #maxStagingObjects: number;
    readonly #minFreeBytes: number;
    readonly #reservationChunkBytes: number;
    readonly #statDiskAvailableBytes: StagingDiskAvailableBytes;
    readonly #capacityLockTimeoutMs: number;
    readonly #stagingCheckTimeoutMs: number;
    readonly #staleReservationMs: number;
    readonly #instanceId = randomUUID();
    #reservedBytes = 0;
    readonly #deferredReleases = new Map<string, () => Promise<void>>();
    readonly #pendingRecordRemovals = new Set<string>();

    constructor(maxConcurrentOrOptions: number | UploadConcurrencyGateOptions = 2) {
        const options =
            typeof maxConcurrentOrOptions === "number"
                ? { maxConcurrent: maxConcurrentOrOptions }
                : maxConcurrentOrOptions;
        this.#maxConcurrent = positiveSafeInteger(options.maxConcurrent ?? 2, "maxConcurrent");
        this.#maxReservedBytes = positiveSafeInteger(
            options.maxReservedBytes ?? DEFAULT_STAGING_QUOTA_BYTES,
            "maxReservedBytes"
        );
        this.#maxStagingObjects = positiveSafeInteger(
            options.maxStagingObjects ?? DEFAULT_STAGING_MAX_OBJECTS,
            "maxStagingObjects"
        );
        this.#minFreeBytes = nonNegativeSafeInteger(
            options.minFreeBytes ?? DEFAULT_MIN_STAGING_FREE_BYTES,
            "minFreeBytes"
        );
        this.#reservationChunkBytes = positiveSafeInteger(
            options.reservationChunkBytes ?? DEFAULT_STAGING_RESERVATION_CHUNK_BYTES,
            "reservationChunkBytes"
        );
        this.#statDiskAvailableBytes = options.statDiskAvailableBytes ?? statDiskAvailableBytes;
        this.#capacityLockTimeoutMs = positiveSafeInteger(
            options.capacityLockTimeoutMs ?? DEFAULT_STAGING_LOCK_TIMEOUT_MS,
            "capacityLockTimeoutMs"
        );
        this.#stagingCheckTimeoutMs = positiveSafeInteger(
            options.stagingCheckTimeoutMs ?? DEFAULT_STAGING_CHECK_TIMEOUT_MS,
            "stagingCheckTimeoutMs"
        );
        this.#staleReservationMs = positiveSafeInteger(
            options.staleReservationMs ?? DEFAULT_STAGING_RESERVATION_STALE_MS,
            "staleReservationMs"
        );
    }

    get reservedBytes(): number {
        return this.#reservedBytes;
    }

    /** Acquire a slot that is visible to every daemon process sharing this staging directory. */
    async tryAcquire(directory: string): Promise<(() => Promise<void>) | null> {
        const root = await prepareCoordinatedStagingRoot(directory);
        return await this.#withCapacityLock(root, async () => {
            const usage = await readStagingUsage(root, this.#staleReservationMs);
            if (usage.slots.length >= this.#maxConcurrent) return null;

            const ownerId = randomUUID();
            const now = Date.now();
            const record: StagingSlotRecord = {
                version: 1,
                kind: "slot",
                ownerId,
                pid: process.pid,
                createdAt: now,
                updatedAt: now
            };
            const recordPath = path.join(coordinationDirectory(root.path), `slot-${ownerId}.json`);
            await writePrivateJsonAtomically(root, recordPath, record);
            let released = false;
            return async () => {
                if (released) return;
                released = true;
                try {
                    await fs.rm(recordPath, { force: true });
                    this.#pendingRecordRemovals.delete(recordPath);
                } catch (error) {
                    this.#pendingRecordRemovals.add(recordPath);
                    throw error;
                }
            };
        });
    }

    /** Reserve staging capacity before any request bytes are written. */
    async reserveStaging(directory: string, declaredContentLength?: number): Promise<UploadStagingReservation> {
        const root = await prepareCoordinatedStagingRoot(directory);
        const initialBytes =
            declaredContentLength === undefined
                ? 0
                : nonNegativeSafeInteger(declaredContentLength, "declaredContentLength");
        if (initialBytes > this.#maxReservedBytes) {
            throw new UploadStagingError("staging_request_too_large", "upload exceeds the maximum staging capacity");
        }

        const ownerId = randomUUID();
        const now = Date.now();
        const record: StagingReservationRecord = {
            version: 1,
            kind: "reservation",
            ownerId,
            pid: process.pid,
            createdAt: now,
            updatedAt: now,
            lifecycle: "receiving",
            reservedBytes: 0
        };
        const recordPath = path.join(coordinationDirectory(root.path), `reservation-${ownerId}.json`);
        await this.#reserveMore(root, recordPath, record, 0, initialBytes, true);
        // Reservation object methods have their own `this`; keep the gate owner explicit.
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        const owner = this;
        let reservedBytes = initialBytes;
        let writtenBytes = 0;
        let released = false;
        let releaseRequested = false;
        let pendingGrowth: Promise<void> | undefined;
        let metadataUpdateTail: Promise<void> = Promise.resolve();
        let releasePromise: Promise<void> | undefined;

        const updateMetadata = (operation: () => Promise<void>): Promise<void> => {
            if (released || releaseRequested) {
                return Promise.reject(new Error("staging reservation has already been released"));
            }
            const update = metadataUpdateTail.then(async () => {
                if (released || releaseRequested) {
                    throw new Error("staging reservation has already been released");
                }
                await owner.#withCapacityLock(
                    root,
                    async () => {
                        if (released || releaseRequested) {
                            throw new Error("staging reservation has already been released");
                        }
                        await operation();
                    },
                    false
                );
            });
            // Preserve FIFO ordering after a failed transition without hiding that failure from its caller.
            metadataUpdateTail = update.catch(() => {});
            return update;
        };

        const reservation: UploadStagingReservation = {
            get reservedBytes(): number {
                return reservedBytes;
            },
            get writtenBytes(): number {
                return writtenBytes;
            },
            get deferred(): boolean {
                return record.lifecycle === "deferred";
            },
            async prepareWrite(byteLength: number): Promise<void> {
                if (released || releaseRequested) throw new Error("staging reservation has already been released");
                nonNegativeSafeInteger(byteLength, "byteLength");
                const targetWrittenBytes = writtenBytes + byteLength;
                if (!Number.isSafeInteger(targetWrittenBytes)) {
                    throw new UploadStagingError(
                        "staging_request_too_large",
                        "upload exceeds the maximum staging capacity"
                    );
                }
                if (targetWrittenBytes <= reservedBytes) return;
                const growth = (async () => {
                    reservedBytes = await owner.#reserveMore(
                        root,
                        recordPath,
                        record,
                        reservedBytes,
                        targetWrittenBytes,
                        false
                    );
                })();
                pendingGrowth = growth;
                try {
                    await growth;
                } finally {
                    if (pendingGrowth === growth) pendingGrowth = undefined;
                }
            },
            noteWritten(byteLength: number): void {
                nonNegativeSafeInteger(byteLength, "byteLength");
                // An aborted pipeline can finish an already-started write after release begins.
                // Its unlinked staging inode no longer consumes tracked capacity, so ignore it.
                if (released || releaseRequested) return;
                if (writtenBytes + byteLength > reservedBytes) {
                    throw new Error("staging write exceeded its reservation");
                }
                writtenBytes += byteLength;
            },
            async setStagingPath(stagingPath: string): Promise<void> {
                await updateMetadata(async () => {
                    const originalStats = await fs.lstat(stagingPath, { bigint: true });
                    if (originalStats.isSymbolicLink() || !originalStats.isDirectory()) {
                        throw new Error("staging path is not a real directory");
                    }
                    const canonicalPath = await fs.realpath(stagingPath);
                    const safePath = safeStagingPath(root.path, canonicalPath);
                    if (!safePath) throw new Error("staging path is outside the configured staging directory");
                    const stagedDirectory = await inspectSecureStagingDirectory(
                        root,
                        safePath,
                        identityOf(originalStats)
                    );
                    const nextRecord: StagingReservationRecord = {
                        ...record,
                        stagingPath: safePath,
                        stagingIdentity: stagedDirectory.identity,
                        lifecycle: "receiving",
                        updatedAt: Date.now()
                    };
                    await writePrivateJsonAtomically(root, recordPath, nextRecord);
                    Object.assign(record, nextRecord);
                });
            },
            async markDeferred(): Promise<void> {
                await updateMetadata(async () => {
                    if (!record.stagingPath || !record.stagingIdentity) {
                        throw new Error("staging reservation has no verified path to defer");
                    }
                    await inspectSecureStagingDirectory(root, record.stagingPath, record.stagingIdentity);
                    const nextRecord: StagingReservationRecord = {
                        ...record,
                        lifecycle: "deferred",
                        updatedAt: Date.now()
                    };
                    await writePrivateJsonAtomically(root, recordPath, nextRecord);
                    Object.assign(record, nextRecord);
                });
            },
            async finish(): Promise<void> {
                if (released || releaseRequested) return;
                await updateMetadata(async () => {
                    const nextReservedBytes = writtenBytes;
                    const unusedBytes = reservedBytes - nextReservedBytes;
                    const nextRecord: StagingReservationRecord = {
                        ...record,
                        reservedBytes: nextReservedBytes,
                        updatedAt: Date.now()
                    };
                    await writePrivateJsonAtomically(root, recordPath, nextRecord);
                    Object.assign(record, nextRecord);
                    owner.#reservedBytes -= unusedBytes;
                    reservedBytes = nextReservedBytes;
                });
            },
            async release(): Promise<void> {
                releasePromise ??= (async () => {
                    releaseRequested = true;
                    // pipeline() may reject on abort before an in-flight Writable._write promise
                    // settles. Join its capacity growth so cleanup subtracts the committed value
                    // and removes any manifest that the late growth wrote.
                    await pendingGrowth?.catch(() => {});
                    // A queued metadata writer may already be waiting for the capacity lock. Join
                    // its FIFO before unlinking so it cannot recreate this reservation afterward.
                    await metadataUpdateTail;
                    if (released) return;
                    released = true;
                    try {
                        await fs.rm(recordPath, { force: true });
                        owner.#pendingRecordRemovals.delete(recordPath);
                    } catch (error) {
                        owner.#pendingRecordRemovals.add(recordPath);
                        throw error;
                    } finally {
                        owner.#reservedBytes -= reservedBytes;
                        reservedBytes = 0;
                        writtenBytes = 0;
                    }
                })();
                await releasePromise;
            }
        };
        return reservation;
    }

    /** Hold a successful iMessage upload's bytes until its deferred staging directory is deleted. */
    async deferReservationUntilCleanup(stagingPath: string, reservation: UploadStagingReservation): Promise<void> {
        const key = await canonicalizeDirectChildPath(stagingPath);
        const previous = this.#deferredReleases.get(key);
        if (previous) await previous();
        if (!reservation.deferred) {
            await reservation.setStagingPath(key);
            await reservation.markDeferred();
        }
        this.#deferredReleases.set(key, async () => await reservation.release());
    }

    /** Called only after `fs.rm` succeeds for a deferred staging directory. */
    async noteStagingPathCleaned(stagingPath: string): Promise<void> {
        const key = await canonicalizeDirectChildPath(stagingPath);
        const release = this.#deferredReleases.get(key);
        if (!release) return;
        this.#deferredReleases.delete(key);
        await release();
    }

    async #releaseMissingDeferredPaths(root: SecureStagingRoot): Promise<void> {
        for (const [stagingPath, release] of [...this.#deferredReleases]) {
            if (path.dirname(stagingPath) !== root.path) continue;
            try {
                await fs.lstat(stagingPath);
            } catch (error) {
                if (!isErrno(error, "ENOENT")) throw error;
                // A different daemon may have performed the successful age sweep. Its gate cannot
                // call this process's closure, so reconcile the local counters on our next locked
                // operation. release() is idempotent if the foreign sweep also removed the manifest.
                this.#deferredReleases.delete(stagingPath);
                await release();
            }
        }
    }

    /** Reconcile stale/foreign-process manifests after directory cleanup or a daemon restart. */
    async reconcileStaging(directory: string, staleRecordMs = this.#staleReservationMs): Promise<void> {
        const root = await prepareCoordinatedStagingRoot(directory);
        await this.#withCapacityLock(root, async () => {
            const ledger = coordinationDirectory(root.path);
            for (const recordPath of [...this.#pendingRecordRemovals]) {
                if (path.dirname(recordPath) !== ledger) continue;
                const basename = path.basename(recordPath);
                const reservationMatch = RESERVATION_FILE_RE.exec(basename);
                const slotMatch = SLOT_FILE_RE.exec(basename);
                if (!reservationMatch && !slotMatch) continue;
                try {
                    const record = await readJson(recordPath);
                    const owned = reservationMatch
                        ? validReservationRecord(root.path, record) && record.ownerId === reservationMatch[1]
                        : slotMatch !== null && validSlotRecord(record) && record.ownerId === slotMatch[1];
                    if (!owned) continue;
                    await fs.rm(recordPath, { force: true });
                    this.#pendingRecordRemovals.delete(recordPath);
                } catch (error) {
                    if (isErrno(error, "ENOENT")) {
                        this.#pendingRecordRemovals.delete(recordPath);
                    }
                    // Any other error stays queued for the next lifecycle sweep.
                }
            }
            await readStagingUsage(root, positiveSafeInteger(staleRecordMs, "staleRecordMs"));
            const now = Date.now();
            const entries = await snapshotMatchingDirectoryEntries(
                ledger,
                undefined,
                "upload staging coordination directory",
                name => LOCK_AUXILIARY_FILE_RE.test(name)
            );
            await assertSecureRootIdentity(root);
            for (const entry of entries) {
                const match = LOCK_AUXILIARY_FILE_RE.exec(entry.name);
                if (!entry.isFile || !match) continue;
                const filePath = path.join(ledger, entry.name);
                try {
                    const [record, stats] = await Promise.all([readJson(filePath), fs.stat(filePath)]);
                    if (
                        validOwnerRecord(record) &&
                        record.ownerId === match[1] &&
                        now - stats.mtimeMs > staleRecordMs
                    ) {
                        await fs.rm(filePath, { force: true });
                    }
                } catch {
                    // Never delete an unrecognized file merely because it uses our directory.
                }
            }
        });
    }

    async #reserveMore(
        root: SecureStagingRoot,
        recordPath: string,
        record: StagingReservationRecord,
        currentReservationBytes: number,
        targetWrittenBytes: number,
        exact: boolean
    ): Promise<number> {
        if (targetWrittenBytes > this.#maxReservedBytes) {
            throw new UploadStagingError("staging_request_too_large", "upload exceeds the maximum staging capacity");
        }
        const roundedTarget = exact
            ? targetWrittenBytes
            : Math.min(
                  this.#maxReservedBytes,
                  Math.ceil(targetWrittenBytes / this.#reservationChunkBytes) * this.#reservationChunkBytes
              );
        const additionalBytes = roundedTarget - currentReservationBytes;
        return await this.#withCapacityLock(root, async () => {
            const usage = await readStagingUsage(root, this.#staleReservationMs);
            const own = usage.reservations.find(item => item.filePath === recordPath);
            if (!own && usage.stagingObjectCount >= this.#maxStagingObjects) {
                throw new UploadStagingError(
                    "staging_object_limit",
                    "upload staging has too many retained objects; retry after cleanup"
                );
            }
            const otherReservedBytes = usage.reservations.reduce(
                (total, item) => total + (item.filePath === recordPath ? 0 : item.record.reservedBytes),
                0
            );
            const aggregateReservedBytes = otherReservedBytes + roundedTarget + usage.untrackedStagedBytes;
            if (!Number.isSafeInteger(aggregateReservedBytes) || aggregateReservedBytes > this.#maxReservedBytes) {
                throw new UploadStagingError(
                    "staging_quota_exceeded",
                    "upload staging capacity is temporarily exhausted"
                );
            }

            let availableBytes: number;
            try {
                availableBytes = await withTimeout(
                    this.#statDiskAvailableBytes(root.path),
                    this.#stagingCheckTimeoutMs,
                    "upload staging space check timed out"
                );
            } catch {
                throw new UploadStagingError("staging_check_failed", "upload staging space could not be checked");
            }
            if (!Number.isSafeInteger(availableBytes) || availableBytes < 0) {
                throw new UploadStagingError(
                    "staging_check_failed",
                    "upload staging space check returned an invalid value"
                );
            }

            const otherReservedButUnwritten = usage.reservations.reduce((total, item) => {
                if (item.filePath === recordPath) return total;
                return total + Math.max(0, item.record.reservedBytes - item.stagedBytes);
            }, 0);
            const ownStagedBytes = own?.stagedBytes ?? 0;
            const projectedReservedButUnwritten =
                otherReservedButUnwritten + Math.max(0, roundedTarget - ownStagedBytes);
            if (availableBytes < this.#minFreeBytes + projectedReservedButUnwritten) {
                throw new UploadStagingError("staging_space_low", "upload staging disk has insufficient free space");
            }

            const nextRecord: StagingReservationRecord = {
                ...record,
                reservedBytes: roundedTarget,
                updatedAt: Date.now()
            };
            await writePrivateJsonAtomically(root, recordPath, nextRecord);
            Object.assign(record, nextRecord);
            this.#reservedBytes += additionalBytes;
            return roundedTarget;
        });
    }

    async #withCapacityLock<T>(
        root: SecureStagingRoot,
        operation: () => Promise<T>,
        reconcileMissingDeferredPaths = true
    ): Promise<T> {
        let release: (() => Promise<void>) | undefined;
        let result!: T;
        let primaryFailed = false;
        let primaryError: unknown;
        try {
            release = await acquireStagingCapacityLock(root, this.#capacityLockTimeoutMs);
            // A reservation metadata transition can itself be the tail that release() is joining.
            // Skipping this local-closure reconciliation for that already-accounted transition
            // avoids a same-reservation release -> metadata-tail cycle while retaining the mutex.
            if (reconcileMissingDeferredPaths) await this.#releaseMissingDeferredPaths(root);
            result = await operation();
        } catch (error) {
            primaryFailed = true;
            primaryError = error;
        }

        let releaseFailed = false;
        try {
            await release?.();
        } catch {
            releaseFailed = true;
        }

        if (primaryFailed) {
            let typedPrimary = false;
            try {
                typedPrimary = primaryError instanceof UploadStagingError;
            } catch {
                // Hostile thrown values cannot escape before the kernel lock release above.
            }
            if (typedPrimary) throw primaryError;
            throw new UploadStagingError(
                "staging_check_failed",
                `upload staging capacity could not be coordinated by ${this.#instanceId.slice(0, 8)}`
            );
        }
        if (releaseFailed) {
            throw new UploadStagingError("staging_check_failed", "upload staging capacity lock could not be released");
        }
        return result;
    }
}

export interface UploadStagingSweeperOptions {
    directory: string;
    maxAgeMs: number;
    uploadGate: UploadConcurrencyGate;
    logger: Logger;
    intervalMs?: number;
    /** Deterministic failure seam for cleanup-retry tests. */
    removePath?: (path: string) => Promise<void>;
}

/**
 * Lifecycle-owned orphan cleanup. Request-time sweeping remains as a fast opportunistic path, but
 * this timer is the durable backstop: a failed rm is retried even if no client uploads again.
 * Each sweep also runs the staging check that guards every attachment send. A failed check is
 * recorded in uploadsBlocked and re-checked on every tick; it never stops Gator from starting.
 */
export class UploadStagingSweeper {
    readonly #directory: string;
    readonly #maxAgeMs: number;
    readonly #intervalMs: number;
    readonly #uploadGate: UploadConcurrencyGate;
    readonly #logger: Logger;
    readonly #removePath?: (path: string) => Promise<void>;
    #timer: NodeJS.Timeout | null = null;
    #inFlight: Promise<void> | null = null;
    #uploadsBlocked = false;

    constructor(options: UploadStagingSweeperOptions) {
        this.#directory = path.resolve(options.directory);
        this.#maxAgeMs = positiveSafeInteger(options.maxAgeMs, "maxAgeMs");
        this.#intervalMs = positiveSafeInteger(options.intervalMs ?? DEFAULT_STAGING_SWEEP_INTERVAL_MS, "intervalMs");
        this.#uploadGate = options.uploadGate;
        this.#logger = options.logger.child({ component: "UploadStagingSweeper" });
        this.#removePath = options.removePath;
    }

    async start(): Promise<void> {
        if (this.#timer) return;
        // runOnce() records a failed staging check instead of throwing, so a bad staging folder
        // never stops Gator from starting. (The check itself creates the folder when it is missing.)
        await this.runOnce();
        this.#timer = setInterval(() => {
            void this.runOnce().catch(error =>
                logSafely(() =>
                    this.#logger.warn(
                        `upload staging cleanup tick failed; retry=pending; ${formatSafeErrorMetadata(error)}`
                    )
                )
            );
        }, this.#intervalMs);
        this.#timer.unref();
    }

    async stop(): Promise<void> {
        if (this.#timer) clearInterval(this.#timer);
        this.#timer = null;
        await this.#inFlight;
    }

    /** Scheduling ownership only; a failed staging check is reported by uploadsBlocked instead. */
    isActive(): boolean {
        return this.#timer !== null;
    }

    /**
     * True while the last staging check failed. Attachment sends may then be refused with 503
     * staging_check_failed until the staging folder is fixed and a later check passes.
     */
    get uploadsBlocked(): boolean {
        return this.#uploadsBlocked;
    }

    async runOnce(): Promise<void> {
        if (this.#inFlight) return await this.#inFlight;
        this.#inFlight = this.#sweep().finally(() => {
            this.#inFlight = null;
        });
        await this.#inFlight;
    }

    async #sweep(): Promise<void> {
        let failed = 0;
        let checkFailed = false;
        let checkError: unknown;
        try {
            for (const prefix of ["gator-upload-", "gator-icon-"] as const) {
                const result = await sweepOldStagingDirs(
                    this.#directory,
                    prefix,
                    this.#maxAgeMs,
                    async cleanedPath => await this.#uploadGate.noteStagingPathCleaned(cleanedPath),
                    this.#removePath
                );
                failed += result.failed;
            }
            await this.#uploadGate.reconcileStaging(this.#directory, this.#maxAgeMs + this.#intervalMs);
        } catch (error) {
            // Every attachment send runs these same checks, so while they fail those sends may be
            // refused. Remember that for health instead of throwing.
            checkFailed = true;
            checkError = error;
        }
        this.#recordStagingCheck(checkFailed, checkError);
        if (failed > 0) {
            logSafely(() =>
                this.#logger.warn(
                    `upload staging cleanup incomplete; failed_count=${boundedUploadLogCount(failed)}; retry=pending`
                )
            );
        }
    }

    /** Log only when the staging check turns from passing to failing or back, then remember it. */
    #recordStagingCheck(checkFailed: boolean, error: unknown): void {
        if (checkFailed && !this.#uploadsBlocked) {
            logSafely(() =>
                this.#logger.warn(
                    `upload staging check failed, so attachment sends may be refused; other services keep running; ${formatSafeErrorMetadata(error)}`
                )
            );
        } else if (!checkFailed && this.#uploadsBlocked) {
            logSafely(() => this.#logger.info("upload staging check passed; attachment sends resumed"));
        }
        this.#uploadsBlocked = checkFailed;
    }
}

/** Convert shared reservation failures into stable API envelopes for either upload route. */
export function stagingUploadClientError(error: unknown): UploadHttpResponse | undefined {
    if (isErrno(error, "ENOSPC") || isErrno(error, "EDQUOT")) {
        return {
            statusCode: 503,
            closeConnection: true,
            body: failure(503, ResponseMessage.SERVICE_UNAVAILABLE, {
                type: "staging_space_low",
                retryable: true,
                message: "upload staging disk ran out of space while writing"
            })
        };
    }
    if (!(error instanceof UploadStagingError)) return undefined;
    const permanent = error.type === "staging_request_too_large";
    const statusCode = permanent ? 413 : 503;
    return {
        statusCode,
        closeConnection: true,
        body: failure(statusCode, permanent ? ResponseMessage.PAYLOAD_TOO_LARGE : ResponseMessage.SERVICE_UNAVAILABLE, {
            type: error.type,
            retryable: !permanent,
            message: error.message
        })
    };
}

function rcsMediaDispatchClientError(error: unknown): UploadHttpResponse | undefined {
    if (!(error instanceof RcsMediaDispatchError)) return undefined;
    const permanent = error.type === "rcs_dispatch_too_large";
    const statusCode = permanent ? 413 : 503;
    return {
        statusCode,
        body: failure(statusCode, permanent ? ResponseMessage.PAYLOAD_TOO_LARGE : ResponseMessage.SERVICE_UNAVAILABLE, {
            type: error.type,
            retryable: !permanent,
            message: error.message
        })
    };
}

function transferRcsPreparationCleanup(
    preparation: Promise<void>,
    root: SecureStagingRoot,
    stagingDirectory: SecureStagingDirectory,
    reservation: UploadStagingReservation,
    uploadGate: UploadConcurrencyGate,
    logger: Logger
): void {
    const cleanup = async (): Promise<void> => {
        try {
            await removeSecureStagingDirectory(root, stagingDirectory);
        } catch (error) {
            try {
                await inspectSecureStagingDirectory(root, stagingDirectory.path, stagingDirectory.identity);
            } catch (checkError) {
                if (isErrno(checkError, "ENOENT")) {
                    await reservation.release();
                    return;
                }
                logSafely(() =>
                    logger.warn(
                        `attachment RCS preparation cleanup identity check failed; ${formatSafeErrorMetadata(checkError)}`
                    )
                );
                throw checkError;
            }
            logSafely(() =>
                logger.warn(
                    `attachment RCS preparation cleanup failed; reservation=retained; ${formatSafeErrorMetadata(error)}`
                )
            );
            // Re-verify and durably bind the original directory identity before the path-keyed gate
            // can observe it. A replacement at the same pathname therefore fails closed here.
            await reservation.markDeferred();
            await uploadGate.deferReservationUntilCleanup(stagingDirectory.path, reservation);
            return;
        }
        await reservation.release();
    };
    const continuation = preparation.then(cleanup, cleanup);
    void continuation.catch(error =>
        logSafely(() =>
            logger.warn(
                `attachment RCS preparation handoff failed; reconciliation=pending; ${formatSafeErrorMetadata(error)}`
            )
        )
    );
}

class ReservedUploadWriter extends Writable {
    #handle?: Awaited<ReturnType<typeof fs.open>>;
    #identity?: StagingPathIdentity;
    #fileBytes = 0;
    #failureSettled = false;
    #failureError?: Error;
    readonly #hash = createHash("sha256");
    #hashRead = false;

    constructor(
        private readonly filePath: string,
        private readonly reservation: UploadStagingReservation,
        private readonly maxFileBytes?: number
    ) {
        super({ autoDestroy: true, emitClose: true });
    }

    get identity(): StagingPathIdentity {
        if (!this.#identity) throw new Error("staging file identity was not captured");
        return this.#identity;
    }

    get failureError(): Error | undefined {
        return this.#failureError;
    }

    digestHex(): string {
        if (this.#hashRead) throw new Error("staging digest was already read");
        this.#hashRead = true;
        return this.#hash.digest("hex");
    }

    override _construct(callback: (error?: Error | null) => void): void {
        void (async () => {
            const handle = await fs.open(
                this.filePath,
                noFollowFlags(fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL),
                0o600
            );
            try {
                this.#handle = handle;
                const stats = await handle.stat({ bigint: true });
                if (!stats.isFile() || stats.nlink !== 1n) {
                    throw new Error("new upload staging file is not a private regular file");
                }
                assertExpectedOwner(stats, "new upload staging file");
                this.#identity = identityOf(stats);
            } catch (error) {
                this.#handle = undefined;
                await handle.close().catch(() => {});
                throw error;
            }
        })().then(
            () => callback(),
            error => {
                let failure: Error;
                if (isErrno(error, "EEXIST") || isErrno(error, "ELOOP")) {
                    failure = new UploadStagingError("staging_check_failed", "upload staging file path is unsafe");
                } else {
                    failure = error instanceof Error ? error : new Error(String(error));
                }
                this.#fail(failure);
                callback(failure);
            }
        );
    }

    override _write(chunk: Buffer | string, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
        void this.#writeChunk(data).then(
            () => callback(),
            error => {
                const failure = error instanceof Error ? error : new Error(String(error));
                this.#fail(failure);
                callback(failure);
            }
        );
    }

    override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
        const handle = this.#handle;
        this.#handle = undefined;
        if (!handle) return callback(error);
        void handle.close().then(
            () => callback(error),
            closeError => {
                const failure = closeError instanceof Error ? closeError : new Error(String(closeError));
                this.#fail(failure);
                callback(error ?? failure);
            }
        );
    }

    #fail(error: Error): void {
        if (this.#failureSettled) return;
        this.#failureSettled = true;
        this.#failureError = error;
    }

    async #writeChunk(data: Buffer): Promise<void> {
        if (this.maxFileBytes !== undefined && this.#fileBytes + data.length > this.maxFileBytes) {
            throw new UploadFileSizeLimitError(this.maxFileBytes);
        }
        await this.reservation.prepareWrite(data.length);
        const handle = this.#handle;
        if (!handle) throw new Error("staging file is not open");
        let offset = 0;
        while (offset < data.length) {
            const { bytesWritten } = await handle.write(data, offset, data.length - offset, null);
            if (bytesWritten < 1) throw new Error("staging file write made no progress");
            offset += bytesWritten;
        }
        this.#fileBytes += data.length;
        this.#hash.update(data);
        this.reservation.noteWritten(data.length);
    }
}

/** Stream one multipart file to disk under a shared byte reservation. */
export async function stageUploadFile(
    source: Readable,
    filePath: string,
    reservation: UploadStagingReservation,
    signal: AbortSignal,
    maxFileBytes?: number,
    parserFailure?: Promise<never>
): Promise<StagedUploadFile> {
    const writer = new ReservedUploadWriter(filePath, reservation, maxFileBytes);
    await new Promise<void>((resolve, reject) => {
        let failure: Error | undefined;
        let finished = false;
        let closed = false;
        const cleanup = (): void => {
            source.off("error", onSourceError);
            source.off("close", onSourceClose);
            writer.off("error", onWriterError);
            writer.off("finish", onWriterFinish);
            writer.off("close", onWriterClose);
            signal.removeEventListener("abort", onAbort);
        };
        const fail = (error: unknown): void => {
            if (closed) return;
            failure ??= writer.failureError ?? (error instanceof Error ? error : new Error(String(error)));
            source.unpipe(writer);
            source.pause();
            if (!source.destroyed) source.destroy();
            if (!writer.destroyed) writer.destroy();
        };
        const onSourceError = (error: Error): void => fail(error);
        const onSourceClose = (): void => {
            if (!source.readableEnded) fail(new Error("Premature close while staging multipart file"));
        };
        const onWriterError = (error: Error): void => fail(error);
        const onWriterFinish = (): void => {
            finished = true;
        };
        const onWriterClose = (): void => {
            if (closed) return;
            closed = true;
            const finalFailure = failure ?? writer.failureError;
            cleanup();
            if (finalFailure) {
                reject(finalFailure);
            } else if (!finished) {
                reject(new Error("Premature close while staging multipart file"));
            } else {
                resolve();
            }
        };
        const onAbort = (): void => fail(abortReason(signal));
        source.once("error", onSourceError);
        source.once("close", onSourceClose);
        writer.once("error", onWriterError);
        writer.once("finish", onWriterFinish);
        writer.once("close", onWriterClose);
        signal.addEventListener("abort", onAbort, { once: true });
        // A prefetched multipart iterator step rejects on malformed EOF even when Busboy leaves the
        // current file stream open. Normal resolution is deliberately ignored and consumed later.
        void parserFailure?.catch(fail);
        if (signal.aborted) {
            onAbort();
            return;
        }
        source.pipe(writer);
    });
    return {
        ...(await identifyStagedUploadFile(filePath, writer.identity)),
        sha256: writer.digestHex()
    };
}

/**
 * Materializes the legacy base64/JSON attachment path inside the same Messages-container staging
 * root as multipart uploads. The returned lease preserves the historical handoff boundary: a
 * success or outcome-unknown result remains quota-accounted, while the current retired transport's
 * proven pre-dispatch failure discards it immediately.
 */
export class SecureBufferedAttachmentStager implements AttachmentStager {
    readonly #directory: string;
    readonly #gate: UploadConcurrencyGate;
    readonly #stageFile: typeof stageUploadFile;

    constructor(
        directory: string,
        gate: UploadConcurrencyGate,
        stageFileImpl: typeof stageUploadFile = stageUploadFile
    ) {
        this.#directory = directory;
        this.#gate = gate;
        this.#stageFile = stageFileImpl;
    }

    async stage(name: string, data: Buffer): Promise<AttachmentStagingLease> {
        const root = await prepareSecureStagingRoot(this.#directory);
        const releaseSlot = await this.#gate.tryAcquire(root.path);
        if (!releaseSlot) {
            throw new UploadStagingError("staging_object_limit", "too many attachment uploads are already in progress");
        }

        let reservation: UploadStagingReservation | undefined;
        let stagedDirectory: SecureStagingDirectory | undefined;
        try {
            reservation = await this.#gate.reserveStaging(root.path, data.length);
            stagedDirectory = await createSecureStagingDirectory(root, "gator-upload-");
            await reservation.setStagingPath(stagedDirectory.path);
            const filePath = path.join(stagedDirectory.path, safeUploadFilename(name, "attachment"));
            const stagedFile = await this.#stageFile(
                Readable.from([data]),
                filePath,
                reservation,
                new AbortController().signal
            );
            await reservation.finish();

            const ownedReservation = reservation;
            const ownedDirectory = stagedDirectory;
            let prepared = false;
            let preserved = false;
            let slotReleased = false;
            const releaseOwnedSlot = async (): Promise<void> => {
                if (slotReleased) return;
                slotReleased = true;
                await releaseSlot();
            };

            return {
                filePath,
                prepareForHandoff: async (): Promise<void> => {
                    if (prepared) return;
                    await assertSecureStagingDirectory(root, ownedDirectory);
                    await identifyStagedUploadFile(filePath, stagedFile);
                    await touchSecureStagingDirectory(root, ownedDirectory, new Date());
                    await ownedReservation.markDeferred();
                    prepared = true;
                },
                preserve: async (): Promise<void> => {
                    if (preserved) return;
                    if (!prepared) throw new Error("attachment staging was not prepared for compatibility handoff");
                    try {
                        await this.#gate.deferReservationUntilCleanup(ownedDirectory.path, ownedReservation);
                        preserved = true;
                    } finally {
                        await releaseOwnedSlot();
                    }
                },
                discard: async (): Promise<void> => {
                    if (preserved) return;
                    try {
                        await removeSecureStagingDirectory(root, ownedDirectory);
                        await ownedReservation.release();
                    } finally {
                        await releaseOwnedSlot();
                    }
                }
            };
        } catch (error) {
            const failure =
                isErrno(error, "ENOSPC") || isErrno(error, "EDQUOT")
                    ? new UploadStagingError(
                          "staging_space_low",
                          "attachment staging disk ran out of space while writing",
                          error
                      )
                    : error;
            if (stagedDirectory) {
                await removeSecureStagingDirectory(root, stagedDirectory).catch(() => {});
            }
            await reservation?.release().catch(() => {});
            await releaseSlot().catch(() => {});
            throw failure;
        }
    }
}

export function declaredUploadLength(header: string | string[] | undefined): number | undefined {
    if (typeof header !== "string" || !/^\d+$/.test(header)) return undefined;
    const value = Number(header);
    return Number.isSafeInteger(value) ? value : undefined;
}

function abortReason(signal: AbortSignal): Error {
    return signal.reason instanceof Error ? signal.reason : new Error("attachment upload aborted");
}

/** Await one multipart iterator step, but reject immediately when the upload deadline/client abort fires. */
function nextWithAbort<T>(iterator: AsyncIterator<T>, signal: AbortSignal): Promise<IteratorResult<T>> {
    if (signal.aborted) return Promise.reject(abortReason(signal));
    return new Promise((resolve, reject) => {
        const onAbort = (): void => {
            signal.removeEventListener("abort", onAbort);
            reject(abortReason(signal));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        iterator.next().then(
            value => {
                signal.removeEventListener("abort", onAbort);
                resolve(value);
            },
            error => {
                signal.removeEventListener("abort", onAbort);
                reject(error);
            }
        );
    });
}

export interface AttachmentUploadDeps {
    sender: MessageSender;
    /** Authoritative chat.db admission; only a one-to-one row with service_name=iMessage qualifies. */
    isExistingOneToOneIMessageChat?: (chatGuid: string) => boolean;
    /** Explicitly opt in only after the installed, pinned helper is verified to support PDF. */
    allowNarrowIMessagePdf?: () => boolean;
    /** Separate live gate for a plain caption in the same narrow iMessage attachment send. */
    allowNarrowIMessageCaption?: () => boolean;
    rcsSender: RcsSender | null;
    /** Availability probe only; RCS target identity is always classified from the chat guid first. */
    rcsActive: () => boolean;
    /**
     * Live "is the sidecar child process up" probe (`RcsSidecarService.isRunning`). Checked
     * before dialing the sidecar so an upload during a supervisor-restart window fails FAST
     * with a 503 (retryable) instead of an ECONNREFUSED 500. Optional (tests / dev wiring).
     */
    rcsReady?: () => boolean;
    /** Exact provider epoch accepted by the process-local RCS identity gate. */
    rcsProviderEpoch?: () => string | undefined;
    /** Override of {@link RCS_MEDIA_MAX_BYTES} for tests; production leaves it unset. */
    rcsMediaMaxBytes?: number;
    /**
     * Report a FAILED async RCS media send back to the app as `message-send-error`, keyed by the
     * given `tempGuid`. Called by the immediate-ack path below when the backgrounded send rejects,
     * so a genuine failure still reaches the bubble even though we already replied 200. Optional so
     * tests / non-RCS setups can omit it (then the tempGuid-present branch stays synchronous).
     */
    onRcsSendError?: (
        tempGuid: string,
        chatGuid: string,
        errorCode: number,
        retryable?: boolean,
        attemptGuid?: string,
        clientAttemptGeneration?: number
    ) => void;
    /**
     * Dedup cache keyed by the client `tempGuid` (share the action ops' instance). The app's
     * outgoing-queue retries an upload under the SAME tempGuid — if the first attempt actually
     * dispatched but its ack was lost (proxy 502 mid-response), the retry must replay the ack,
     * not upload the picture to the recipient a second time.
     */
    idempotency?: IdempotencyCache<unknown>;
    auth: AuthConfig;
    logger: Logger;
    /** Shared across every public listener so aggregate staging concurrency and reserved bytes stay bounded. */
    uploadGate?: UploadConcurrencyGate;
    /** Shared across every listener; owns background RCS payload capacity until each relay settles. */
    rcsMediaDispatchGate?: RcsMediaDispatchGate;
    /** Wall-clock budget for receiving + staging the multipart body. Defaults to 30 minutes. */
    uploadTimeoutMs?: number;
    /** Injectable writer seam for deterministic ENOSPC cleanup tests. */
    stageFile?: (
        source: Readable,
        filePath: string,
        reservation: UploadStagingReservation,
        signal: AbortSignal,
        maxFileBytes?: number,
        parserFailure?: Promise<never>
    ) => Promise<StagedUploadFile | void>;
    /** Injectable reader seam; production uses the identity-checked, abort-aware staged-file reader. */
    readStagedUploadFile?: typeof readStagedUploadFile;
    /**
     * Exact Messages-container staging directory for the narrowly admitted attachment helper.
     * Falls back to the OS temp dir when unset (non-macOS / no container).
     */
    imessageStagingDir?: string;
}

/**
 * Streamed attachment upload — the multipart counterpart to the base64 JSON `send-attachment`
 * operation. RCS media is base64-relayed to the sidecar under a separate aggregate dispatch budget.
 * The independently gated iMessage branch admits one small JPEG/PNG or PDF to an existing one-to-one
 * chat, with PDF requiring its own live helper capability. Generic helper mutations
 * remain disabled. Auth uses the JSON operations' password and lockout policy.
 */
export function mountAttachmentUploadRoute(app: FastifyInstance, deps: AttachmentUploadDeps): void {
    const uploadGate = deps.uploadGate ?? new UploadConcurrencyGate();
    const rcsMediaDispatchGate = deps.rcsMediaDispatchGate ?? new RcsMediaDispatchGate();
    const readRcsStagedUploadFile = deps.readStagedUploadFile ?? readStagedUploadFile;
    const messagingGateway = createMessagingGateway({
        imessageTransport: () => deps.sender,
        rcsTransport: () => deps.rcsSender ?? undefined,
        rcsEnabled: () => deps.rcsActive(),
        rcsReady: () => (deps.rcsReady ? deps.rcsReady() : true),
        rcsProviderEpoch: () => deps.rcsProviderEpoch?.(),
        mediaDispatchGate: rcsMediaDispatchGate,
        onRcsSendError: deps.onRcsSendError
    });
    const configuredTimeout = deps.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
    const uploadTimeoutMs =
        Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : DEFAULT_UPLOAD_TIMEOUT_MS;
    const configuredRcsMediaMaxBytes = deps.rcsMediaMaxBytes ?? RCS_MEDIA_MAX_BYTES;
    const rcsMediaMaxBytes =
        Number.isSafeInteger(configuredRcsMediaMaxBytes) && configuredRcsMediaMaxBytes > 0
            ? configuredRcsMediaMaxBytes
            : RCS_MEDIA_MAX_BYTES;
    // A directory's mtime does not advance while bytes are written inside its file. Never let a
    // concurrent request's orphan sweep remove a still-active upload before its deadline.
    const stagingSweepAgeMs = stagingSweepAgeMsForUploadTimeout(uploadTimeoutMs);
    const assertNarrowIMessageCaption = (text: string | undefined): void => {
        if (text === undefined) return;
        if (text.trim().length === 0) {
            throw new AttachmentRoutingFieldError(
                "invalid_attachment_text",
                "iMessage attachment caption must not be blank"
            );
        }
        if (deps.allowNarrowIMessageCaption?.() !== true) {
            throw new AttachmentRoutingFieldError(
                "imessage_attachment_caption_unavailable",
                "iMessage attachment captions are unavailable"
            );
        }
    };
    const admitStagedUpload = (
        chatGuid: string,
        voiceUpload = false
    ):
        | { admission: Extract<MessagingStagedAttachmentAdmission, { kind: "ready" }> }
        | { response: UploadHttpResponse } => {
        if (!isRcsChatGuid(chatGuid)) {
            const unavailable = (): UploadHttpResponse => ({
                statusCode: 503,
                body: failure(503, ResponseMessage.SERVICE_UNAVAILABLE, {
                    type: voiceUpload ? "imessage_voice_unavailable" : "imessage_attachment_unavailable",
                    retryable: true,
                    message: voiceUpload
                        ? "iMessage voice upload is unavailable"
                        : "iMessage attachment upload is unavailable"
                })
            });
            if (
                !(voiceUpload ? deps.sender.canSendNarrowVoice() : deps.sender.canSendNarrowAttachment()) ||
                !deps.idempotency ||
                !deps.isExistingOneToOneIMessageChat
            ) {
                return { response: unavailable() };
            }
            if (
                !/^(?:iMessage|any);-;.+$/s.test(chatGuid) ||
                chatGuid.includes("\0") ||
                chatGuid.includes("\r") ||
                chatGuid.includes("\n") ||
                Buffer.byteLength(chatGuid, "utf8") > 1024 ||
                Buffer.from(chatGuid, "utf8").toString("utf8") !== chatGuid
            ) {
                return {
                    response: {
                        statusCode: 400,
                        body: failure(400, ResponseMessage.BAD_REQUEST, {
                            type: "invalid_imessage_chat_guid",
                            retryable: false,
                            message: "attachment target must be an existing one-to-one iMessage chat"
                        })
                    }
                };
            }
            try {
                if (!deps.isExistingOneToOneIMessageChat(chatGuid)) {
                    return {
                        response: {
                            statusCode: 404,
                            body: failure(404, ResponseMessage.NOT_FOUND, {
                                type: "imessage_chat_not_found",
                                retryable: false,
                                message: "one-to-one iMessage chat is unavailable"
                            })
                        }
                    };
                }
            } catch {
                return { response: unavailable() };
            }
            return {
                admission: {
                    kind: "ready",
                    transport: "imessage",
                    async dispatch(input, owner, onOutcomeUnknown) {
                        try {
                            owner?.retainSuccessFor(RCS_SEND_ATTEMPT_REPLAY_TTL_MS);
                            return voiceUpload
                                ? await deps.sender.sendNarrowVoiceFile({ chatGuid, filePath: input.filePath })
                                : await deps.sender.sendNarrowAttachmentFile({
                                      chatGuid,
                                      filePath: input.filePath,
                                      message: input.message
                                  });
                        } catch (error) {
                            if (messageDispatchMayHaveOccurred(error)) {
                                onOutcomeUnknown?.();
                                owner?.retainRejection();
                            }
                            throw error;
                        }
                    }
                }
            };
        }
        if (voiceUpload) {
            return {
                response: {
                    statusCode: 400,
                    body: failure(400, ResponseMessage.BAD_REQUEST, {
                        type: "imessage_voice_mode_invalid",
                        retryable: false,
                        message: "voice upload requires an existing one-to-one iMessage chat"
                    })
                }
            };
        }
        const admission = messagingGateway.admitStagedAttachmentSend(chatGuid);
        if (admission.kind === "ready") return { admission };
        return {
            response:
                admission.reason === "rcs-bridge-unavailable"
                    ? rcsBridgeUnavailableUploadResponse()
                    : rcsUnavailableUploadResponse()
        };
    };

    app.post("/api/v1/message/attachment/upload", async (request, reply) => {
        // Reuses the pre-body onRequest decision in production; standalone tests evaluate once here.
        const requestAuth = await authenticateFastifyRequest(request, deps.auth);
        if (rejectFastifyAuth(reply, requestAuth)) return reply;

        if (!request.isMultipart()) {
            return reply
                .header("Connection", "close")
                .status(400)
                .send(failure(400, ResponseMessage.BAD_REQUEST, { message: "expected multipart/form-data" }));
        }

        let stagingRoot: SecureStagingRoot;
        try {
            stagingRoot = await prepareSecureStagingRoot(deps.imessageStagingDir ?? os.tmpdir());
        } catch (error) {
            logSafely(() =>
                deps.logger.error(`attachment staging initialization failed; ${formatSafeErrorMetadata(error)}`)
            );
            return reply
                .header("Connection", "close")
                .status(503)
                .send(
                    failure(503, ResponseMessage.SERVICE_UNAVAILABLE, {
                        type: "staging_check_failed",
                        retryable: true,
                        message: "upload staging directory is unavailable"
                    })
                );
        }
        const stagingBase = stagingRoot.path;
        let releaseUploadSlot: (() => Promise<void>) | null;
        try {
            releaseUploadSlot = await uploadGate.tryAcquire(stagingBase);
        } catch (error) {
            const clientError = stagingUploadClientError(error);
            if (!clientError) throw error;
            return reply.header("Connection", "close").status(clientError.statusCode).send(clientError.body);
        }
        if (!releaseUploadSlot) {
            return reply
                .header("Connection", "close")
                .status(503)
                .send(
                    failure(503, ResponseMessage.SERVICE_UNAVAILABLE, {
                        type: "upload_busy",
                        retryable: true,
                        message: "too many attachment uploads are already in progress"
                    })
                );
        }

        const fields: Record<string, string> = {};
        let tmpDir: string | undefined;
        let stagedDirectory: SecureStagingDirectory | undefined;
        let filePath: string | undefined;
        let stagedFile: StagedUploadFile | undefined;
        let fileName = "attachment";
        let mimeType = "application/octet-stream";
        let truncated = false;
        let fileParts = 0;
        let fieldParts = 0;
        let stagingReservation: UploadStagingReservation | undefined;
        let routedChatGuid: string | undefined;
        let routedAdmission: Extract<MessagingStagedAttachmentAdmission, { kind: "ready" }> | undefined;
        let sendViaRcs = false;
        let voiceUpload = false;
        // Preserve the historical outcome-unknown boundary: only a confirmed/ambiguous legacy
        // handoff may outlive `finally`. The current retired transport fails before dispatch, so its
        // staging directory is removed immediately.
        let deferCleanup = false;
        let rcsPreparationBarrier: Promise<void> | undefined;
        let rcsPreparationDisposition: MessagingStagedRcsDispatchAttempt["preparationDisposition"] | undefined;
        let rcsPreparationCleanupHandoff:
            | {
                  preparation: Promise<void>;
                  stagingDirectory: SecureStagingDirectory;
                  reservation: UploadStagingReservation;
              }
            | undefined;
        const uploadAbort = new AbortController();
        const onClientAbort = (): void => uploadAbort.abort(new UploadAbortedError());
        // Node normally emits `aborted` for an incomplete request, but `close` is the definitive
        // transport signal. The completeness check prevents a normal post-body close from
        // cancelling downstream dispatch.
        const onClientClose = (): void => {
            if (!request.raw.complete) onClientAbort();
        };
        request.raw.once("aborted", onClientAbort);
        request.raw.once("close", onClientClose);
        const uploadTimer = setTimeout(
            () => uploadAbort.abort(new UploadTimeoutError(uploadTimeoutMs)),
            uploadTimeoutMs
        );
        uploadTimer.unref();

        let response: UploadHttpResponse | undefined;
        try {
            upload: {
                // The byte budget is shared with group icons, so either route must be able to
                // reclaim any old staging directory that would otherwise keep the shared quota full.
                for (const prefix of ["gator-upload-", "gator-icon-"] as const) {
                    await sweepOldStagingDirs(
                        stagingBase,
                        prefix,
                        stagingSweepAgeMs,
                        async cleanedPath => await uploadGate.noteStagingPathCleaned(cleanedPath)
                    ).catch(() => {});
                }
                if (uploadAbort.signal.aborted) throw abortReason(uploadAbort.signal);

                // Content-Length covers multipart framing as well as the file, so it is a safe
                // conservative pre-reservation. `finish()` shrinks it to actual staged bytes.
                stagingReservation = await uploadGate.reserveStaging(
                    stagingBase,
                    declaredUploadLength(request.headers["content-length"])
                );
                const activeReservation = stagingReservation;
                if (uploadAbort.signal.aborted) throw abortReason(uploadAbort.signal);

                // Consume every part in order. The client appends text fields BEFORE the file, so by the
                // time we finish the loop all fields are known; the file is streamed to disk when reached.
                // Ask the parser to yield one item beyond each public count limit so this route can
                // classify the excess itself. The plugin's exact-limit event can otherwise leave its
                // async iterator pending after it unpipes an unread request body.
                request.raw.pause();
                const closingBoundary = trackMultipartClosingBoundary(request.raw, request.headers["content-type"]);
                const parts = request.parts({
                    limits: { files: 2, fields: 21, fieldSize: MULTIPART_FIELD_MAX_BYTES }
                });
                const stopParts = (): void => {
                    request.raw.pause();
                    try {
                        const stopped = parts.return?.();
                        if (stopped) void Promise.resolve(stopped).catch(() => {});
                    } catch {
                        // The request may already have torn down the multipart iterator.
                    }
                };
                uploadAbort.signal.addEventListener("abort", stopParts, { once: true });
                let partsCompleted = false;
                let pendingNext: ReturnType<typeof parts.next> | undefined;
                try {
                    while (true) {
                        const next = await (pendingNext ?? nextWithAbort(parts, uploadAbort.signal));
                        pendingNext = undefined;
                        if (next.done) break;
                        const part = next.value;
                        if (part.type === "file") {
                            fileParts += 1;
                            if (fileParts > 1) {
                                part.file.resume();
                                throw new MultipartLimitError("files");
                            }
                            routedChatGuid = fields.chatGuid;
                            if (!routedChatGuid) {
                                part.file.resume();
                                throw new AttachmentRoutingFieldError(
                                    "chat_guid_required_before_file",
                                    "chatGuid must be provided before the attachment file"
                                );
                            }
                            if (fields.uploadKind !== undefined && fields.uploadKind !== "imessage_voice") {
                                part.file.resume();
                                throw new AttachmentRoutingFieldError(
                                    "imessage_voice_mode_invalid",
                                    "uploadKind must be imessage_voice when provided"
                                );
                            }
                            voiceUpload = fields.uploadKind === "imessage_voice";
                            // Bind the transport before staging. An RCS guid may never inherit the
                            // legacy iMessage size limit or container path when its bridge is unavailable.
                            const preflight = admitStagedUpload(routedChatGuid, voiceUpload);
                            if ("response" in preflight) {
                                part.file.resume();
                                response = { ...preflight.response, closeConnection: true };
                                break upload;
                            }
                            routedAdmission = preflight.admission;
                            sendViaRcs = routedAdmission.transport === "rcs";
                            fileName = safeUploadFilename(part.filename || fields.name, "attachment");
                            mimeType = part.mimetype || mimeType;
                            // Retain the reviewed Messages-container staging boundary for the gated
                            // iMessage attachment path; generic helper mutations cannot consume it.
                            if (uploadAbort.signal.aborted) throw abortReason(uploadAbort.signal);
                            stagedDirectory = await createSecureStagingDirectory(stagingRoot, "gator-upload-");
                            tmpDir = stagedDirectory.path;
                            await activeReservation.setStagingPath(tmpDir);
                            filePath = path.join(tmpDir, fileName);
                            // The async-iterator wrapper is important: on malformed EOF, Busboy closes
                            // its file stream early. A direct pipeline can wait forever, while the
                            // iterator reports `Premature close` and lets us return a clean 400.
                            const abortFile = (): void => {
                                part.file.destroy(abortReason(uploadAbort.signal));
                            };
                            uploadAbort.signal.addEventListener("abort", abortFile, { once: true });
                            try {
                                // Keep exactly one ordered parser step in flight. Its rejection is
                                // the only reliable malformed-EOF signal while Busboy leaves this
                                // file stream open; a normal next part remains stashed for the loop.
                                pendingNext = nextWithAbort(parts, uploadAbort.signal);
                                const parserFailure = pendingNext.then<never>(
                                    nextPart => {
                                        // Fastify destroys the current file before converting its
                                        // internal unexpected-EOF error into iterator completion.
                                        // A valid boundary can also complete the iterator before a
                                        // backpressured writer observes `end`, but does not destroy
                                        // that still-readable file.
                                        if (nextPart.done && part.file.destroyed && !part.file.readableEnded) {
                                            throw new Error("Premature close while parsing multipart file");
                                        }
                                        return new Promise<never>(() => {});
                                    },
                                    error => {
                                        throw error;
                                    }
                                );
                                // Custom test/development writers may intentionally ignore the
                                // optional parser-failure seam. Keep that independent promise
                                // observed so a local writer failure cannot also surface as an
                                // unhandled multipart rejection after the response settles.
                                void parserFailure.catch(() => {});
                                const staged = await (deps.stageFile ?? stageUploadFile)(
                                    part.file,
                                    filePath,
                                    activeReservation,
                                    uploadAbort.signal,
                                    sendViaRcs ? rcsMediaMaxBytes : IMESSAGE_ATTACHMENT_UPLOAD_MAX_BYTES,
                                    parserFailure
                                );
                                stagedFile = staged ?? (await identifyStagedUploadFile(filePath));
                                await assertSecureStagingDirectory(stagingRoot, stagedDirectory);
                            } finally {
                                uploadAbort.signal.removeEventListener("abort", abortFile);
                            }
                            // With throwFileSizeLimit:false, busboy flags an over-limit file instead of throwing.
                            if (part.file.truncated) truncated = true;
                        } else {
                            fieldParts += 1;
                            if (fieldParts > 20) throw new MultipartLimitError("fields");
                            if (part.valueTruncated) {
                                const textField = part.fieldname === "text";
                                throw new AttachmentRoutingFieldError(
                                    textField ? "attachment_text_too_large" : "multipart_field_too_large",
                                    textField
                                        ? `text must be no larger than ${ATTACHMENT_TEXT_MAX_UTF8_BYTES} UTF-8 bytes`
                                        : "multipart field exceeds the maximum size"
                                );
                            }
                            if (part.fieldname === "chatGuid" && fields.chatGuid !== undefined) {
                                throw new AttachmentRoutingFieldError(
                                    "duplicate_chat_guid",
                                    "chatGuid may only be provided once"
                                );
                            }
                            if (UNIQUE_ATTACHMENT_FIELDS.has(part.fieldname) && fields[part.fieldname] !== undefined) {
                                throw new AttachmentRoutingFieldError(
                                    "duplicate_attachment_field",
                                    `${part.fieldname} may only be provided once`
                                );
                            }
                            fields[part.fieldname] = String(part.value);
                        }
                    }
                    closingBoundary.assertComplete();
                    partsCompleted = true;
                } finally {
                    if (!partsCompleted) stopParts();
                    uploadAbort.signal.removeEventListener("abort", stopParts);
                    closingBoundary.stop();
                }

                // Drop conservative multipart overhead / unused chunk windows. The remaining
                // reservation equals bytes that stay on disk until this request's cleanup.
                await activeReservation.finish();
                if (uploadAbort.signal.aborted) throw abortReason(uploadAbort.signal);

                // The deadline bounds body receipt + disk staging, not downstream dispatch (whose
                // transports have their own timeouts). Once every part is safely staged, stop it.
                clearTimeout(uploadTimer);
                request.raw.off("aborted", onClientAbort);
                request.raw.off("close", onClientClose);

                if (truncated) {
                    response = {
                        statusCode: 400,
                        body: failure(400, ResponseMessage.BAD_REQUEST, {
                            message: "attachment exceeds the maximum size"
                        })
                    };
                    break upload;
                }
                if (!filePath) {
                    response = {
                        statusCode: 400,
                        body: failure(400, ResponseMessage.BAD_REQUEST, { message: "no file part in upload" })
                    };
                    break upload;
                }
                const chatGuid = routedChatGuid;
                if (!chatGuid) {
                    response = {
                        statusCode: 400,
                        body: failure(400, ResponseMessage.BAD_REQUEST, { message: "missing chatGuid" })
                    };
                    break upload;
                }
                if (sendViaRcs && fields.uploadKind !== undefined) {
                    throw new AttachmentRoutingFieldError(
                        "imessage_voice_mode_invalid",
                        "uploadKind is only supported for iMessage voice uploads"
                    );
                }
                if (!sendViaRcs) {
                    const allowed = new Set(
                        voiceUpload
                            ? ["chatGuid", "tempGuid", "name", "uploadKind"]
                            : ["chatGuid", "tempGuid", "name", "text"]
                    );
                    if (Object.keys(fields).some(field => !allowed.has(field))) {
                        throw new AttachmentRoutingFieldError(
                            "imessage_attachment_fields_unsupported",
                            voiceUpload
                                ? "iMessage voice upload accepts only chatGuid, tempGuid, uploadKind, and name"
                                : "iMessage attachment upload accepts only chatGuid, tempGuid, name, and text"
                        );
                    }
                    if (voiceUpload && fields.uploadKind !== "imessage_voice") {
                        throw new AttachmentRoutingFieldError(
                            "imessage_voice_mode_invalid",
                            "uploadKind must precede the voice file"
                        );
                    }
                    if (!fields.tempGuid?.trim()) {
                        throw new AttachmentRoutingFieldError(
                            "imessage_retry_key_required",
                            "iMessage attachment upload requires a stable tempGuid"
                        );
                    }
                }
                const tempGuid = parseTempGuid(fields.tempGuid);
                const clientAttemptGeneration = parseClientAttemptGeneration(fields.clientAttemptGeneration);
                if (clientAttemptGeneration !== undefined && !tempGuid) {
                    throw new AttachmentRoutingFieldError(
                        "invalid_client_attempt_generation",
                        "clientAttemptGeneration requires a non-empty tempGuid"
                    );
                }
                // `subject` is the legacy spelling the RCS branch has historically forwarded as
                // media text. Give it the exact same semantic byte bound as the additive `text`
                // field so an alias cannot bypass the transport contract.
                const subject = fields.subject ? parseAttachmentText(fields.subject, "subject") : undefined;
                const text = parseAttachmentText(fields.text);
                const selectedMessageGuid = parseSelectedMessageGuid(fields.selectedMessageGuid);
                const partIndex = parseAttachmentPartIndex(fields.partIndex, selectedMessageGuid);
                if (text !== undefined && subject !== undefined) {
                    throw new AttachmentRoutingFieldError(
                        "attachment_text_subject_conflict",
                        "text and the legacy subject field cannot both be non-empty"
                    );
                }
                if (sendViaRcs && selectedMessageGuid !== undefined) {
                    throw new AttachmentRoutingFieldError(
                        "rcs_reply_unsupported",
                        "the RCS attachment transport does not support reply metadata"
                    );
                }
                if (!sendViaRcs && !voiceUpload) assertNarrowIMessageCaption(text);
                const name = safeUploadFilename(fields.name, fileName);

                // A helper may disconnect or the chat may disappear during a slow body upload.
                // Recheck the narrow admission immediately before any irreversible dispatch.
                if (!sendViaRcs) {
                    const preflight = admitStagedUpload(chatGuid, voiceUpload);
                    if ("response" in preflight) {
                        response = preflight.response;
                        break upload;
                    }
                    if (preflight.admission.transport !== "imessage") {
                        throw new Error("iMessage upload routing invariant failed");
                    }
                    routedAdmission = preflight.admission;
                }

                let rcsMediaBytes = 0;
                // Pre-flights for an RCS-routed upload (an RCS;-; guid can never fall through to
                // iMessage). Repeat after staging so a live disable/restart during body receipt also
                // fails specifically rather than dialing a stale bridge or changing transports.
                if (sendViaRcs) {
                    const preflight = admitStagedUpload(chatGuid);
                    if ("response" in preflight) {
                        response = preflight.response;
                        break upload;
                    }
                    if (preflight.admission.transport !== "rcs") {
                        throw new Error("RCS upload routing invariant failed");
                    }
                    routedAdmission = preflight.admission;
                    // Over Google's media limit → permanent 413 BEFORE the whole-file base64 read
                    // (memory guard + an honest "don't retry this file" signal).
                    if (!stagedFile || !stagedDirectory) throw new Error("staged RCS file identity is unavailable");
                    rcsMediaBytes = stagedFile.size;
                    if (rcsMediaBytes > rcsMediaMaxBytes) {
                        response = {
                            statusCode: 413,
                            body: failure(413, ResponseMessage.PAYLOAD_TOO_LARGE, {
                                type: "media_too_large",
                                retryable: false,
                                message: `RCS media exceeds the configured ${rcsMediaMaxBytes}-byte limit`
                            })
                        };
                        break upload;
                    }
                }

                const uploadedPath = filePath;
                const dispatch = async (idempotencyLease?: IdempotencyLease): Promise<SendResult> => {
                    const admission = routedAdmission;
                    if (!admission) throw new Error("attachment upload routing invariant failed");

                    // The route owns the staged file, while the admitted RCS capability owns the
                    // encoded-memory reservation and physical transport. The gateway acquires its
                    // shared capacity before invoking this loader.
                    if (admission.transport === "rcs") {
                        const attempt = admission.dispatch(
                            {
                                name,
                                mimeType,
                                text: text ?? subject,
                                tempGuid,
                                clientAttemptGeneration,
                                encodedBytes: base64EncodedByteLength(rcsMediaBytes),
                                loadDataBase64: async signal => {
                                    if (!stagedDirectory || !stagedFile) {
                                        throw new Error("staged RCS file identity is unavailable");
                                    }
                                    return (
                                        await readRcsStagedUploadFile(
                                            stagingRoot,
                                            stagedDirectory,
                                            uploadedPath,
                                            stagedFile,
                                            rcsMediaMaxBytes,
                                            signal
                                        )
                                    ).toString("base64");
                                },
                                onBackgroundSendError: (error, retryable) =>
                                    logSafely(() =>
                                        deps.logger.warn(
                                            `attachment rcs background send failed; retryable=${retryable}; ${formatSafeErrorMetadata(error)}`
                                        )
                                    ),
                                onBackgroundCompletionError: error =>
                                    logSafely(() =>
                                        deps.logger.error(
                                            `attachment rcs background completion failed; ${formatSafeErrorMetadata(error)}`
                                        )
                                    )
                            },
                            idempotencyLease
                        );
                        // Capture this synchronously before awaiting the forceable logical outcome.
                        // Cleanup below must not race a cancellation-insensitive staged-file read.
                        rcsPreparationBarrier = attempt.preparation;
                        rcsPreparationDisposition = attempt.preparationDisposition;
                        return attempt.outcome;
                    }

                    // The narrow iMessage branch passes the verified on-disk path without a base64 copy.
                    if (!stagedDirectory || !stagedFile) {
                        throw new Error("staged iMessage file identity is unavailable");
                    }
                    await assertSecureStagingDirectory(stagingRoot, stagedDirectory);
                    await identifyStagedUploadFile(uploadedPath, stagedFile);
                    if (voiceUpload) {
                        await assertNarrowIMessageVoice(uploadedPath, stagedFile, name, fileName, mimeType);
                    } else {
                        await assertNarrowIMessageAttachment(
                            uploadedPath,
                            stagedFile,
                            name,
                            fileName,
                            mimeType,
                            deps.allowNarrowIMessagePdf?.() === true
                        );
                    }
                    // Capability loss during a slow upload must fail before the one-way helper call.
                    if (!voiceUpload) assertNarrowIMessageCaption(text);
                    // Preserve the uncertain-outcome retention boundary. This touch must succeed
                    // before durable state changes; a proven pre-dispatch failure is reclaimed below.
                    await touchSecureStagingDirectory(stagingRoot, stagedDirectory, new Date());
                    // Persist deferred state immediately before helper dispatch so an
                    // outcome-unknown handoff remains recoverable across a crash.
                    await activeReservation.markDeferred();
                    const result = await admission.dispatch(
                        {
                            filePath: uploadedPath,
                            name,
                            message: text,
                            subject,
                            selectedMessageGuid,
                            partIndex,
                            tempGuid
                        },
                        idempotencyLease,
                        () => {
                            // An outcome-unknown dispatch may have consumed the path. Preserve
                            // both its staging lifetime and same-key failure tombstone.
                            deferCleanup = true;
                        }
                    );
                    deferCleanup = true;
                    // Directory mtime is otherwise anchored to file creation. A helper success gets
                    // its full historical retention window rather than borrowing upload time.
                    if (tmpDir) {
                        const handoffAt = new Date();
                        await touchSecureStagingDirectory(stagingRoot, stagedDirectory, handoffAt).catch(() =>
                            logSafely(() => deps.logger.warn("could not refresh attachment staging handoff time"))
                        );
                    }
                    return result;
                };

                // Dedup a retried upload by tempGuid: a retry whose FIRST attempt dispatched but lost
                // its ack replays that ack (no duplicate picture); a replay skips dispatch entirely, so
                // this request's freshly-staged temp file is simply swept by `finally` (deferCleanup
                // stays false on the replay path).
                const fingerprint = idempotencyFingerprint("send-attachment-upload", {
                    chatGuid,
                    ...(voiceUpload ? { voiceUpload: true } : {}),
                    name,
                    subject,
                    text,
                    selectedMessageGuid,
                    partIndex,
                    sendViaRcs,
                    mimeType,
                    size: stagedFile?.size,
                    sha256: stagedFile?.sha256
                });
                const result =
                    tempGuid && deps.idempotency
                        ? await deps.idempotency.run(tempGuid, fingerprint, dispatch)
                        : await dispatch();
                response = { statusCode: 200, body: success(result) };
            }
        } catch (e) {
            const reason = uploadAbort.signal.aborted ? abortReason(uploadAbort.signal) : e;
            const preparationDisposition = rcsPreparationDisposition ? await rcsPreparationDisposition : "ordinary";
            if (preparationDisposition !== "ordinary") {
                if (!rcsPreparationBarrier || !stagedDirectory || !stagingReservation) {
                    throw new Error("RCS media preparation cleanup handoff invariant failed", { cause: e });
                }
                rcsPreparationCleanupHandoff = {
                    preparation: rcsPreparationBarrier,
                    stagingDirectory: stagedDirectory,
                    reservation: stagingReservation
                };
            }
            if (preparationDisposition === "media_preparation_timeout" && isRcsMediaPreparationTimeout(reason)) {
                response = rcsMediaPreparationTimeoutUploadResponse();
            } else if (reason instanceof UploadTimeoutError) {
                logSafely(() => deps.logger.warn("attachment upload timed out"));
                // We deliberately stop consuming the body; close this connection after the 503 so
                // unread attacker-controlled bytes cannot become the next keep-alive request.
                response = {
                    statusCode: 503,
                    closeConnection: true,
                    body: failure(503, ResponseMessage.SERVICE_UNAVAILABLE, {
                        type: "upload_timeout",
                        retryable: true,
                        message: reason.message
                    })
                };
            } else if (reason instanceof UploadAbortedError || request.raw.aborted) {
                logSafely(() => deps.logger.warn("attachment upload aborted by the client"));
                // The peer is gone, so there is no response to preserve; `finally` still closes
                // the partial write, removes its staging directory, and returns the gate slot.
                response = undefined;
            } else if (reason instanceof AttachmentRoutingFieldError) {
                response = {
                    statusCode: 400,
                    closeConnection: true,
                    body: failure(400, ResponseMessage.BAD_REQUEST, {
                        type: reason.type,
                        retryable: false,
                        message: reason.message
                    })
                };
            } else if (reason instanceof UploadFilenameError) {
                response = {
                    statusCode: 400,
                    closeConnection: true,
                    body: failure(400, ResponseMessage.BAD_REQUEST, {
                        type: "invalid_filename",
                        retryable: false,
                        message: reason.message
                    })
                };
            } else if (reason instanceof IdempotencyCacheError) {
                const retryable = reason.status === 503;
                const message = retryable
                    ? ResponseMessage.SERVICE_UNAVAILABLE
                    : reason.status === 409
                      ? ResponseMessage.CONFLICT
                      : ResponseMessage.BAD_REQUEST;
                response = {
                    statusCode: reason.status,
                    body: failure(reason.status, message, { type: reason.type, retryable, message: reason.message })
                };
            } else if (reason instanceof IdempotencyOutcomeUnknownError) {
                response = {
                    statusCode: 500,
                    body: failure(500, ResponseMessage.SERVER_ERROR, {
                        type: IDEMPOTENCY_OUTCOME_UNKNOWN_TYPE,
                        retryable: false,
                        message: IDEMPOTENCY_OUTCOME_UNKNOWN_MESSAGE
                    })
                };
            } else if (reason instanceof UploadFileSizeLimitError) {
                response = {
                    statusCode: 413,
                    closeConnection: true,
                    body: failure(413, ResponseMessage.PAYLOAD_TOO_LARGE, {
                        type: sendViaRcs ? "media_too_large" : "imessage_attachment_too_large",
                        retryable: false,
                        message: sendViaRcs
                            ? `RCS media exceeds the configured ${reason.maxBytes}-byte limit`
                            : `iMessage attachment exceeds the configured ${reason.maxBytes}-byte limit`
                    })
                };
            } else {
                response =
                    rcsMediaDispatchClientError(reason) ??
                    stagingUploadClientError(reason) ??
                    multipartClientError(reason);
                if (!response) {
                    const envelope = createInternalErrorEnvelope(deps.logger, reason, {
                        kind: "http-request"
                    });
                    response = {
                        statusCode: 500,
                        closeConnection: true,
                        body: envelope
                    };
                }
            }
        } finally {
            clearTimeout(uploadTimer);
            request.raw.off("aborted", onClientAbort);
            request.raw.off("close", onClientClose);
            if (rcsPreparationCleanupHandoff) {
                transferRcsPreparationCleanup(
                    rcsPreparationCleanupHandoff.preparation,
                    stagingRoot,
                    rcsPreparationCleanupHandoff.stagingDirectory,
                    rcsPreparationCleanupHandoff.reservation,
                    uploadGate,
                    deps.logger
                );
                // The observed continuation now exclusively owns these resources. Clearing the
                // request-local references prevents the ordinary finally path from double-cleaning.
                rcsPreparationBarrier = undefined;
                tmpDir = undefined;
                stagedDirectory = undefined;
                stagingReservation = undefined;
            }
            // Sender shutdown may force-settle the public outcome while the old generation's
            // loader is still physically pinned to this path. Keep route-owned staging until that
            // loader has either detached all bytes or failed closed.
            if (rcsPreparationBarrier) await rcsPreparationBarrier;
            // RCS cleans up after its base64-read barrier; other error paths clean up immediately.
            // Only a legacy success or outcome-unknown iMessage handoff defers to the sweeper. The
            // current retired transport is a proven pre-dispatch failure and cleans up here.
            let stagingCleaned = !tmpDir;
            if (tmpDir && stagedDirectory && !deferCleanup) {
                try {
                    await removeSecureStagingDirectory(stagingRoot, stagedDirectory);
                    stagingCleaned = true;
                } catch (error) {
                    // Recursive rm can report a late traversal error after another teardown path
                    // already removed the directory. Reconcile the observable path before deciding
                    // to retain capacity; a genuinely present path remains charged for the sweeper.
                    try {
                        await inspectSecureStagingDirectory(stagingRoot, tmpDir, stagedDirectory.identity);
                        stagingCleaned = false;
                    } catch (checkError) {
                        if (isErrno(checkError, "ENOENT")) {
                            stagingCleaned = true;
                        } else {
                            stagingCleaned = false;
                            logSafely(() =>
                                deps.logger.warn(
                                    `attachment staging cleanup identity check failed; ${formatSafeErrorMetadata(checkError)}`
                                )
                            );
                        }
                    }
                    if (!stagingCleaned) {
                        logSafely(() =>
                            deps.logger.warn(
                                `attachment staging cleanup failed; reservation=retained; ${formatSafeErrorMetadata(error)}`
                            )
                        );
                    }
                }
            }
            if (stagingReservation) {
                if (stagingCleaned || !deferCleanup) {
                    await stagingReservation
                        .release()
                        .catch(error =>
                            logSafely(() =>
                                deps.logger.warn(
                                    `attachment staging manifest release failed; reconciliation=pending; ${formatSafeErrorMetadata(error)}`
                                )
                            )
                        );
                } else if (tmpDir) {
                    // iMessage consumes the path asynchronously after its ack. The next age-based
                    // sweep releases these bytes only after the directory is actually removed.
                    await uploadGate
                        .deferReservationUntilCleanup(tmpDir, stagingReservation)
                        .catch(error =>
                            logSafely(() =>
                                deps.logger.warn(
                                    `attachment staging deferral manifest update failed; ${formatSafeErrorMetadata(error)}`
                                )
                            )
                        );
                }
            }
            await releaseUploadSlot().catch(error =>
                logSafely(() =>
                    deps.logger.warn(
                        `attachment upload slot release failed; reconciliation=pending; ${formatSafeErrorMetadata(error)}`
                    )
                )
            );
        }

        // Request-owned staging is gone before the response unless logical RCS authority settled
        // before raw preparation. That observed continuation retains staging and media capacity,
        // while this request returns only the ordinary upload slot.
        if (!response) return reply;
        if (response.closeConnection || !request.raw.complete) reply.header("Connection", "close");
        return reply.status(response.statusCode).send(response.body);
    });
}
