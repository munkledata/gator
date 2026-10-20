import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { failure, ResponseMessage } from "@bluebubbles/protocol";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import type { AttachmentStager, AttachmentStagingLease } from "../messaging/MessageSender";
import { abortReason, safeUploadFilename, UploadFileSizeLimitError, type UploadHttpResponse } from "./multipartUpload";
import {
    assertExpectedOwner,
    assertSecureStagingDirectory,
    canonicalizeDirectChildPath,
    createSecureStagingDirectory,
    identifyStagedUploadFile,
    identityOf,
    inspectSecureStagingDirectory,
    isErrno,
    noFollowFlags,
    nonNegativeSafeInteger,
    positiveSafeInteger,
    prepareSecureStagingRoot,
    removeSecureStagingDirectory,
    safeStagingPath,
    sweepOldStagingDirs,
    touchSecureStagingDirectory,
    type SecureStagingDirectory,
    type SecureStagingRoot,
    type StagedUploadFile,
    type StagingPathIdentity
} from "./uploadStagingFs";

export function logSafely(invoke: () => void): void {
    try {
        invoke();
    } catch {
        // Diagnostics must never control upload, cleanup, or background-work lifecycles.
    }
}

/** Default wall-clock budget for receiving and staging one multipart upload. */
export const DEFAULT_UPLOAD_TIMEOUT_MS = 30 * 60 * 1000;
const MIN_STAGING_SWEEP_AGE_MS = 15 * 60 * 1000;
const STAGING_SWEEP_SAFETY_MS = 5 * 60 * 1000;

/** Maximum bytes all of this daemon's uploads may reserve in staging at once. */
export const DEFAULT_STAGING_QUOTA_BYTES = 4 * 1024 * 1024 * 1024;
/** Always leave at least 1 GiB available on the filesystem that owns the staging directory. */
export const DEFAULT_MIN_STAGING_FREE_BYTES = 1 * 1024 * 1024 * 1024;
/** Bound zero-byte/pathless objects as well as bytes; avoids inode and directory exhaustion. */
export const DEFAULT_STAGING_MAX_OBJECTS = 512;
/** Unknown-length uploads reserve ahead in small windows instead of buffering the request. */
const DEFAULT_STAGING_RESERVATION_CHUNK_BYTES = 8 * 1024 * 1024;
/** Retry orphan cleanup even when no later upload arrives. */
export const DEFAULT_STAGING_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
/** A free-space check that takes longer fails with a retryable 503 instead of stalling the capacity queue. */
const DEFAULT_STAGING_CHECK_TIMEOUT_MS = 5_000;
/**
 * Longer than any upload can hold a slot on purpose: the longest body deadline, its sweep margin and
 * one sweep tick (40 minutes).
 */
const UPLOAD_SLOT_EXPIRY_MS = DEFAULT_UPLOAD_TIMEOUT_MS + STAGING_SWEEP_SAFETY_MS + DEFAULT_STAGING_SWEEP_INTERVAL_MS;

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
    /** Test seam; production uses the bounded default. */
    stagingCheckTimeoutMs?: number;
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

export interface UploadStagingReservation {
    readonly reservedBytes: number;
    readonly writtenBytes: number;
    readonly deferred: boolean;
    prepareWrite(byteLength: number): Promise<void>;
    noteWritten(byteLength: number): void;
    /** Associate the reservation with the exact, prefix-validated staging directory before writing. */
    setStagingPath(stagingPath: string): Promise<void>;
    /**
     * Mark the upload as handed off to Messages after re-checking its folder; its bytes then stay
     * reserved until the folder is deleted.
     */
    markDeferred(): Promise<void>;
    finish(): Promise<void>;
    release(): Promise<void>;
}

async function statDiskAvailableBytes(directory: string): Promise<number> {
    const stats = await fs.statfs(directory);
    const available = BigInt(stats.bavail) * BigInt(stats.bsize);
    return available > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(available);
}

function boundedUploadLogCount(value: number): string {
    if (!Number.isSafeInteger(value) || value < 0) return "unknown";
    return value > 999 ? "999+" : String(value);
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

/** Any unexpected failure inside a gate check becomes a retryable 503, never a 500. */
function asStagingCheckFailure(error: unknown): UploadStagingError {
    return error instanceof UploadStagingError
        ? error
        : new UploadStagingError("staging_check_failed", "upload staging folder failed its safety check");
}

/** One reservation's byte counts, as the gate sees them. */
interface ReservationBytes {
    reservedBytes: number;
    writtenBytes: number;
}

/**
 * Shared concurrency and staging-volume gate for every upload route, the attachment stager (legacy
 * JSON attachments, contact cards, locations and scheduled attachments) and every public listener.
 *
 * Everything is counted in this process's memory, and separate instances share nothing, so every
 * surface must be given the same instance (composeAttachmentWrites does). Gator supports one daemon
 * per macOS user. The Electron single-instance lock enforces that only for app launches; a headless
 * or test daemon, or a brief overlap during a relaunch, can run a second gate on the same folder.
 * Limits are then per process; deletion stays age-only, so nothing is deleted early. A slot held for
 * more than 40 minutes is treated as lost and freed for the next upload. Reservations never expire:
 * each is released by its owner, or by a restart, which starts from zero. Folders left on disk are
 * not counted, and only the age-based sweep deletes them.
 *
 * A known Content-Length is reserved before multipart parsing. It is the whole multipart body, not
 * just the file, so it deliberately overestimates disk use until `finish()` shrinks the reservation
 * to bytes actually written. Chunked requests have no trustworthy upfront size; they reserve small
 * windows immediately before each disk write. New reservations and growth are checked and committed
 * one at a time, so two uploads can never both claim the same quota or free space. The free-space
 * check also subtracts reserved-but-not-yet-written bytes.
 */
export class UploadConcurrencyGate {
    readonly #maxConcurrent: number;
    readonly #maxReservedBytes: number;
    readonly #maxStagingObjects: number;
    readonly #minFreeBytes: number;
    readonly #reservationChunkBytes: number;
    readonly #statDiskAvailableBytes: StagingDiskAvailableBytes;
    readonly #stagingCheckTimeoutMs: number;
    /** Each slot in use, with the time it was taken. */
    readonly #slots = new Map<symbol, number>();
    /** Every reservation that is not released yet, including deferred iMessage handoffs. */
    readonly #reservations = new Set<ReservationBytes>();
    /** Deferred handoffs by canonical folder path. Each is released once its folder is gone. */
    readonly #deferredReleases = new Map<string, () => Promise<void>>();
    /** The last capacity check in the queue; the next one starts after it settles. */
    #capacityQueue: Promise<void> = Promise.resolve();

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
        this.#stagingCheckTimeoutMs = positiveSafeInteger(
            options.stagingCheckTimeoutMs ?? DEFAULT_STAGING_CHECK_TIMEOUT_MS,
            "stagingCheckTimeoutMs"
        );
    }

    /** Bytes held by every unreleased reservation. The leak tests read this. */
    get reservedBytes(): number {
        let total = 0;
        for (const reservation of this.#reservations) total += reservation.reservedBytes;
        return total;
    }

    /** Unreleased reservations, deferred ones included; the object limit counts these. Tests read it. */
    get stagingObjectCount(): number {
        return this.#reservations.size;
    }

    /**
     * Take one upload slot, or return null when every slot is in use. The returned release is
     * idempotent. Slots are counted for the whole gate, so the directory is not needed; it stays so
     * callers and test subclasses keep one signature.
     *
     * A slot is normally given back when its request ends. One held for more than 40 minutes is
     * treated as lost and handed to the next upload, so one stuck request cannot refuse every
     * attachment send until Gator restarts. Its late release then frees nothing.
     */
    async tryAcquire(_directory: string): Promise<(() => Promise<void>) | null> {
        const now = Date.now();
        if (this.#slots.size >= this.#maxConcurrent) {
            for (const [slot, takenAt] of this.#slots) {
                if (now - takenAt > UPLOAD_SLOT_EXPIRY_MS) this.#slots.delete(slot);
            }
            if (this.#slots.size >= this.#maxConcurrent) return null;
        }
        const slot = Symbol("upload slot");
        this.#slots.set(slot, now);
        return async () => {
            this.#slots.delete(slot);
        };
    }

    /** Reserve staging capacity before any request bytes are written. */
    async reserveStaging(directory: string, declaredContentLength?: number): Promise<UploadStagingReservation> {
        let root: SecureStagingRoot;
        try {
            root = await prepareSecureStagingRoot(directory);
        } catch {
            throw new UploadStagingError("staging_check_failed", "upload staging root is unsafe or unavailable");
        }
        const initialBytes =
            declaredContentLength === undefined
                ? 0
                : nonNegativeSafeInteger(declaredContentLength, "declaredContentLength");
        if (initialBytes > this.#maxReservedBytes) {
            throw new UploadStagingError("staging_request_too_large", "upload exceeds the maximum staging capacity");
        }

        const bytes: ReservationBytes = { reservedBytes: 0, writtenBytes: 0 };
        await this.#reserveMore(root, bytes, initialBytes, true);
        // Reservation object methods have their own `this`; keep the gate owner explicit.
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        const owner = this;
        let verifiedPath: string | undefined;
        let verifiedIdentity: StagingPathIdentity | undefined;
        let deferred = false;
        let released = false;
        let releaseRequested = false;
        let pendingGrowth: Promise<void> | undefined;
        let metadataUpdateTail: Promise<void> = Promise.resolve();
        let releasePromise: Promise<void> | undefined;

        // Folder checks run in call order, and release() waits for any that already started.
        const updateMetadata = (operation: () => Promise<void>): Promise<void> => {
            if (released || releaseRequested) {
                return Promise.reject(new Error("staging reservation has already been released"));
            }
            const update = metadataUpdateTail.then(async () => {
                if (released || releaseRequested) {
                    throw new Error("staging reservation has already been released");
                }
                try {
                    await operation();
                } catch (error) {
                    throw asStagingCheckFailure(error);
                }
            });
            // Preserve FIFO ordering after a failed transition without hiding that failure from its caller.
            metadataUpdateTail = update.catch(() => {});
            return update;
        };

        const reservation: UploadStagingReservation = {
            get reservedBytes(): number {
                return bytes.reservedBytes;
            },
            get writtenBytes(): number {
                return bytes.writtenBytes;
            },
            get deferred(): boolean {
                return deferred;
            },
            async prepareWrite(byteLength: number): Promise<void> {
                if (released || releaseRequested) throw new Error("staging reservation has already been released");
                nonNegativeSafeInteger(byteLength, "byteLength");
                const targetWrittenBytes = bytes.writtenBytes + byteLength;
                if (!Number.isSafeInteger(targetWrittenBytes)) {
                    throw new UploadStagingError(
                        "staging_request_too_large",
                        "upload exceeds the maximum staging capacity"
                    );
                }
                if (targetWrittenBytes <= bytes.reservedBytes) return;
                const growth = owner.#reserveMore(root, bytes, targetWrittenBytes, false);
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
                if (bytes.writtenBytes + byteLength > bytes.reservedBytes) {
                    throw new Error("staging write exceeded its reservation");
                }
                bytes.writtenBytes += byteLength;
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
                    verifiedPath = safePath;
                    verifiedIdentity = stagedDirectory.identity;
                    deferred = false;
                });
            },
            async markDeferred(): Promise<void> {
                await updateMetadata(async () => {
                    if (!verifiedPath || !verifiedIdentity) {
                        throw new Error("staging reservation has no verified path to defer");
                    }
                    // The folder must still hold only this upload's one file before Messages sees it.
                    await inspectSecureStagingDirectory(root, verifiedPath, verifiedIdentity);
                    deferred = true;
                });
            },
            async finish(): Promise<void> {
                if (released || releaseRequested) return;
                // Give back the conservative multipart overhead and any unused growth window.
                await updateMetadata(async () => {
                    bytes.reservedBytes = bytes.writtenBytes;
                });
            },
            async release(): Promise<void> {
                releasePromise ??= (async () => {
                    releaseRequested = true;
                    // pipeline() may reject on abort before an in-flight write's growth settles. Join it,
                    // even while it still waits its turn, so the bytes it commits are released too.
                    await pendingGrowth?.catch(() => {});
                    // Join a folder check that already started, so it cannot finish after the release.
                    await metadataUpdateTail;
                    if (released) return;
                    released = true;
                    owner.#reservations.delete(bytes);
                    bytes.reservedBytes = 0;
                    bytes.writtenBytes = 0;
                })();
                await releasePromise;
            }
        };
        return reservation;
    }

    /**
     * Hold a successful iMessage handoff's bytes until its folder is deleted. If the handoff cannot be
     * recorded, release the bytes now and rethrow: the folder still waits for the age-based sweep,
     * which is the only code that deletes handed-off folders.
     */
    async deferReservationUntilCleanup(stagingPath: string, reservation: UploadStagingReservation): Promise<void> {
        try {
            const key = await canonicalizeDirectChildPath(stagingPath);
            const previous = this.#deferredReleases.get(key);
            if (previous) await previous();
            if (!reservation.deferred) {
                await reservation.setStagingPath(key);
                await reservation.markDeferred();
            }
            this.#deferredReleases.set(key, async () => await reservation.release());
        } catch (error) {
            // A replacement gate's release may itself fail; it must not hide why the deferral failed.
            await reservation.release().catch(() => {});
            throw error;
        }
    }

    /** Called by the age sweep, only after it has removed a staging folder. */
    async noteStagingPathCleaned(stagingPath: string): Promise<void> {
        const key = await canonicalizeDirectChildPath(stagingPath);
        const release = this.#deferredReleases.get(key);
        if (!release) return;
        this.#deferredReleases.delete(key);
        await release();
    }

    /**
     * Release deferred handoffs whose folder is already gone, for example one a person deleted by
     * hand. The sweeper calls this on every tick. It never throws: a path it cannot check now is
     * checked again on the next tick.
     */
    async releaseMissingDeferredPaths(): Promise<void> {
        for (const [stagingPath, release] of [...this.#deferredReleases]) {
            let missing = false;
            try {
                await fs.lstat(stagingPath);
            } catch (error) {
                missing = isErrno(error, "ENOENT");
            }
            if (!missing) continue;
            this.#deferredReleases.delete(stagingPath);
            await release().catch(() => {});
        }
    }

    /**
     * Check every limit, then commit the reservation's new size. The first call for a reservation
     * reserves exactly the declared size and adds one staging object; later calls grow it in
     * chunk-sized windows.
     */
    async #reserveMore(
        root: SecureStagingRoot,
        bytes: ReservationBytes,
        targetWrittenBytes: number,
        initial: boolean
    ): Promise<void> {
        if (targetWrittenBytes > this.#maxReservedBytes) {
            throw new UploadStagingError("staging_request_too_large", "upload exceeds the maximum staging capacity");
        }
        const roundedTarget = initial
            ? targetWrittenBytes
            : Math.min(
                  this.#maxReservedBytes,
                  Math.ceil(targetWrittenBytes / this.#reservationChunkBytes) * this.#reservationChunkBytes
              );
        await this.#oneAtATime(async () => {
            if (initial && this.#reservations.size >= this.#maxStagingObjects) {
                throw new UploadStagingError(
                    "staging_object_limit",
                    "upload staging has too many retained objects; retry after cleanup"
                );
            }
            // Take both sums before the free-space probe. While it is awaited, other uploads can only
            // write, shrink or release, so this snapshot can only be stricter than the disk.
            let otherReservedBytes = 0;
            let unwrittenBytes = roundedTarget - bytes.writtenBytes;
            for (const other of this.#reservations) {
                if (other === bytes) continue;
                otherReservedBytes += other.reservedBytes;
                unwrittenBytes += other.reservedBytes - other.writtenBytes;
            }
            const aggregateReservedBytes = otherReservedBytes + roundedTarget;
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
            // Written bytes are already missing from availableBytes; promised but unwritten ones are not.
            if (availableBytes < this.#minFreeBytes + unwrittenBytes) {
                throw new UploadStagingError("staging_space_low", "upload staging disk has insufficient free space");
            }

            bytes.reservedBytes = roundedTarget;
            if (initial) this.#reservations.add(bytes);
        });
    }

    /** Run capacity checks one at a time, in arrival order. A failed check never blocks the next. */
    #oneAtATime(check: () => Promise<void>): Promise<void> {
        const turn = this.#capacityQueue.then(check);
        this.#capacityQueue = turn.catch(() => {});
        return turn;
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
 * this timer is the durable backstop: a failed removal is retried even if no client uploads again.
 * Each sweep also runs the staging check that guards every attachment send. A failed check is
 * recorded in uploadsBlocked and re-checked on every tick; it never stops Gator from starting.
 * A folder the sweep cannot inspect or delete (for example one holding a stray `.DS_Store`) is only
 * counted in the cleanup-incomplete warning and never blocks uploads.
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
     * True while the last check found the staging root unusable. Attachment sends may then be refused
     * with 503 staging_check_failed until the staging folder is fixed and a later check passes.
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
            await this.#uploadGate.releaseMissingDeferredPaths();
        } catch (error) {
            // Only an unusable staging root gets here; every upload route checks that same root first,
            // so those sends are being refused. Remember it for health instead of throwing.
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
 * Stages one in-memory attachment (legacy JSON attachments, contact cards, locations and scheduled
 * attachments) inside the same Messages-container staging root as multipart uploads. A success or
 * outcome-unknown hand-off keeps its bytes counted until the age-based sweep deletes the folder; a
 * proven pre-dispatch failure discards it at once.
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
                    try {
                        if (!prepared) {
                            // Unreachable from today's callers, which always prepare first. Give the bytes back
                            // so a caller mistake cannot hold them until restart; the folder waits for the sweep.
                            await ownedReservation.release().catch(() => {});
                            throw new Error("attachment staging was not prepared for compatibility handoff");
                        }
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
                    } finally {
                        // Release even if the folder stays: nothing else would release these bytes, and a
                        // folder that is left behind waits for the age-based sweep. The slot is returned even
                        // if a replacement gate's release throws.
                        try {
                            await ownedReservation.release();
                        } finally {
                            await releaseOwnedSlot();
                        }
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
