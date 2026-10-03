import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import {
    PRIVATE_API_OWNERSHIP_RECEIPT_MAX_BYTES,
    PRIVATE_API_OWNERSHIP_RECEIPT_VERSION,
    matchesPrivateApiArtifactIdentity,
    parsePrivateApiOwnershipReceiptJson,
    serializePrivateApiOwnershipReceipt,
    type PrivateApiArtifactIdentity,
    type PrivateApiHandshakeIdentity,
    type PrivateApiOwnershipReceipt,
    type PrivateApiOwnershipRole
} from "@bluebubbles/admin-contract";
import {
    assertOwnerOnlyDirectory,
    ensureOwnerOnlyDirectory,
    fsyncOwnerOnlyDirectory,
    readFileDescriptorBufferBounded,
    writeOwnerOnlyFileAtomic,
    writeOwnerOnlyFileExclusive,
    type OwnerOnlyDirectory
} from "../core/ownerOnlyFs";
import {
    createPrivateApiVolumeResolver,
    type PrivateApiVolumeResolver
} from "./privateApiFilesystem";

const FILE_MODE = 0o600;
const MACOS_O_NOFOLLOW_ANY = 0x20000000;
const MAX_HANDSHAKE_BYTES = 4 * 1024;
const OWNERSHIP_CONFLICT_MESSAGE = "private API artifacts are present without matching Gator ownership evidence";
const OWNERSHIP_CLEANUP_MESSAGE = "private API owned artifact cleanup did not complete";

type ArtifactKind = "socket" | "handshake";

interface ImmediateIdentity {
    readonly dev: bigint;
    readonly ino: bigint;
    readonly uid: bigint;
    readonly mode: bigint;
    readonly nlink: bigint;
    readonly size: bigint;
    readonly birthtimeNs: bigint;
    readonly ctimeNs: bigint;
    readonly mtimeNs: bigint;
}

interface ArtifactObservation {
    readonly identity: ImmediateIdentity;
    readonly volumeUuid?: string;
    readonly sha256?: string;
}

interface ReceiptObservation {
    readonly receipt: PrivateApiOwnershipReceipt;
    readonly serialized: string;
    readonly identity: ImmediateIdentity;
}

type ArtifactInspection =
    | { readonly state: "absent" }
    | { readonly state: "mismatch" }
    | { readonly state: "exact"; readonly observation: ArtifactObservation };

export interface PrivateApiArtifactOwnershipOptions {
    /** Gator-private 0700 root. Each fixed role owns exactly `<root>/<role>.json`. */
    readonly receiptRoot: string;
    readonly role: PrivateApiOwnershipRole;
    /** Reviewed runtime paths. They are intentionally never serialized into the receipt. */
    readonly socketPath: string;
    readonly handshakeFilePath: string;
    /** One fresh, operation-local volume snapshot; injectable for focused reboot checks. */
    readonly createVolumeResolver?: () => PrivateApiVolumeResolver;
}

export class PrivateApiArtifactOwnershipConflictError extends Error {
    constructor() {
        super(OWNERSHIP_CONFLICT_MESSAGE);
        this.name = "PrivateApiArtifactOwnershipConflictError";
    }
}

export class PrivateApiArtifactCleanupError extends Error {
    constructor(cause?: unknown) {
        super(OWNERSHIP_CLEANUP_MESSAGE, { cause });
        this.name = "PrivateApiArtifactCleanupError";
    }
}

class PrivateApiArtifactMismatchError extends Error {
    constructor() {
        super(OWNERSHIP_CONFLICT_MESSAGE);
        this.name = "PrivateApiArtifactMismatchError";
    }
}

function isErrno(error: unknown, code: string): boolean {
    return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === code;
}

function noFollowFlags(flags: number): number {
    if (typeof fs.constants.O_NOFOLLOW !== "number") {
        throw new Error("O_NOFOLLOW is required for private API artifact ownership");
    }
    return flags | (process.platform === "darwin" ? MACOS_O_NOFOLLOW_ANY : fs.constants.O_NOFOLLOW);
}

function exactAbsolutePath(value: string): string {
    if (!path.isAbsolute(value) || path.resolve(value) !== value) {
        throw new Error("private API artifact path must be an exact absolute path");
    }
    return value;
}

function immediateIdentity(stats: fs.BigIntStats): ImmediateIdentity {
    return {
        dev: stats.dev,
        ino: stats.ino,
        uid: stats.uid,
        mode: stats.mode,
        nlink: stats.nlink,
        size: stats.size,
        birthtimeNs: stats.birthtimeNs,
        ctimeNs: stats.ctimeNs,
        mtimeNs: stats.mtimeNs
    };
}

function stableIdentity(identity: ImmediateIdentity, volumeUuid?: string): PrivateApiArtifactIdentity {
    return {
        ...(volumeUuid === undefined ? {} : { volumeUuid }),
        dev: identity.dev.toString(10),
        ino: identity.ino.toString(10),
        uid: identity.uid.toString(10),
        mode: identity.mode.toString(10),
        nlink: identity.nlink.toString(10),
        size: identity.size.toString(10),
        birthtimeNs: identity.birthtimeNs.toString(10)
    };
}

function sameImmediate(left: ImmediateIdentity, right: ImmediateIdentity): boolean {
    return (
        left.dev === right.dev &&
        left.ino === right.ino &&
        left.uid === right.uid &&
        left.mode === right.mode &&
        left.nlink === right.nlink &&
        left.size === right.size &&
        left.birthtimeNs === right.birthtimeNs &&
        left.ctimeNs === right.ctimeNs &&
        left.mtimeNs === right.mtimeNs
    );
}

/** Directory contents legitimately change size/timestamps and, on macOS, nlink with child links. */
function sameParentIdentity(left: ImmediateIdentity, right: ImmediateIdentity): boolean {
    return (
        left.dev === right.dev &&
        left.ino === right.ino &&
        left.uid === right.uid &&
        left.mode === right.mode &&
        left.birthtimeNs === right.birthtimeNs
    );
}

function assertCurrentOwner(identity: ImmediateIdentity): void {
    const euid = process.geteuid?.();
    if (euid === undefined || identity.uid !== BigInt(euid)) {
        throw new Error("private API artifact owner is invalid");
    }
}

function assertArtifactShape(stats: fs.BigIntStats, kind: ArtifactKind): void {
    const identity = immediateIdentity(stats);
    const euid = process.geteuid?.();
    if (
        euid === undefined ||
        identity.uid !== BigInt(euid) ||
        stats.isSymbolicLink() ||
        stats.nlink !== 1n ||
        (stats.mode & 0o777n) !== BigInt(FILE_MODE)
    ) {
        throw new PrivateApiArtifactMismatchError();
    }
    if (kind === "socket" ? !stats.isSocket() : !stats.isFile()) {
        throw new PrivateApiArtifactMismatchError();
    }
    if (kind === "handshake" && stats.size > BigInt(MAX_HANDSHAKE_BYTES)) {
        throw new PrivateApiArtifactMismatchError();
    }
}

function openPinnedParent(targetPath: string): { fd: number; identity: ImmediateIdentity } {
    const parentPath = path.dirname(targetPath);
    if (fs.realpathSync.native(parentPath) !== parentPath) {
        throw new Error("private API artifact parent path is not canonical");
    }
    const fd = fs.openSync(parentPath, noFollowFlags(fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0)));
    try {
        const descriptorStats = fs.fstatSync(fd, { bigint: true });
        const pathStats = fs.lstatSync(parentPath, { bigint: true });
        if (
            !descriptorStats.isDirectory() ||
            descriptorStats.isSymbolicLink() ||
            !pathStats.isDirectory() ||
            pathStats.isSymbolicLink()
        ) {
            throw new Error("private API artifact parent is not a real directory");
        }
        const descriptorIdentity = immediateIdentity(descriptorStats);
        const pathIdentity = immediateIdentity(pathStats);
        assertCurrentOwner(descriptorIdentity);
        assertCurrentOwner(pathIdentity);
        if (!sameParentIdentity(descriptorIdentity, pathIdentity)) {
            throw new Error("private API artifact parent changed identity");
        }
        return { fd, identity: descriptorIdentity };
    } catch (error) {
        fs.closeSync(fd);
        throw error;
    }
}

function assertPinnedParent(targetPath: string, fd: number, expected: ImmediateIdentity): void {
    const descriptorStats = fs.fstatSync(fd, { bigint: true });
    const pathStats = fs.lstatSync(path.dirname(targetPath), { bigint: true });
    if (
        !sameParentIdentity(expected, immediateIdentity(descriptorStats)) ||
        !sameParentIdentity(expected, immediateIdentity(pathStats))
    ) {
        throw new Error("private API artifact parent changed identity");
    }
}

function hashExactFile(fd: number, size: number): string {
    const contents = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
        const count = fs.readSync(fd, contents, offset, size - offset, offset);
        if (count <= 0) throw new PrivateApiArtifactMismatchError();
        offset += count;
    }
    if (fs.readSync(fd, Buffer.alloc(1), 0, 1, size) !== 0) {
        throw new PrivateApiArtifactMismatchError();
    }
    return createHash("sha256").update(contents).digest("hex");
}

function captureArtifact(
    targetPath: string,
    kind: ArtifactKind,
    resolveVolume: PrivateApiVolumeResolver
): ArtifactObservation | null {
    const parent = openPinnedParent(targetPath);
    let fileFd: number | undefined;
    try {
        let initialStats: fs.BigIntStats;
        try {
            initialStats = fs.lstatSync(targetPath, { bigint: true });
        } catch (error) {
            if (isErrno(error, "ENOENT")) {
                assertPinnedParent(targetPath, parent.fd, parent.identity);
                return null;
            }
            throw error;
        }
        assertArtifactShape(initialStats, kind);
        const initial = immediateIdentity(initialStats);
        if (initial.dev !== parent.identity.dev) throw new PrivateApiArtifactMismatchError();
        const volumeUuid = resolveVolume(path.dirname(targetPath), initial.dev);
        let sha256: string | undefined;

        if (kind === "handshake") {
            if (typeof fs.constants.O_NONBLOCK !== "number") {
                throw new Error("O_NONBLOCK is required for private API artifact ownership");
            }
            fileFd = fs.openSync(targetPath, noFollowFlags(fs.constants.O_RDONLY | fs.constants.O_NONBLOCK));
            const descriptorStats = fs.fstatSync(fileFd, { bigint: true });
            assertArtifactShape(descriptorStats, kind);
            if (!sameImmediate(initial, immediateIdentity(descriptorStats))) {
                throw new PrivateApiArtifactMismatchError();
            }
            sha256 = hashExactFile(fileFd, Number(initial.size));
            const afterHash = fs.fstatSync(fileFd, { bigint: true });
            if (!sameImmediate(initial, immediateIdentity(afterHash))) {
                throw new PrivateApiArtifactMismatchError();
            }
        }

        const finalStats = fs.lstatSync(targetPath, { bigint: true });
        assertArtifactShape(finalStats, kind);
        if (!sameImmediate(initial, immediateIdentity(finalStats))) {
            throw new PrivateApiArtifactMismatchError();
        }
        assertPinnedParent(targetPath, parent.fd, parent.identity);
        return {
            identity: initial,
            ...(volumeUuid === undefined ? {} : { volumeUuid }),
            ...(sha256 === undefined ? {} : { sha256 })
        };
    } finally {
        if (fileFd !== undefined) fs.closeSync(fileFd);
        fs.closeSync(parent.fd);
    }
}

function inspectArtifact(
    targetPath: string,
    kind: ArtifactKind,
    expected: PrivateApiArtifactIdentity | PrivateApiHandshakeIdentity | null,
    resolveVolume: PrivateApiVolumeResolver
): ArtifactInspection {
    let observed: ArtifactObservation | null;
    try {
        observed = captureArtifact(targetPath, kind, resolveVolume);
    } catch (error) {
        if (error instanceof PrivateApiArtifactMismatchError) return { state: "mismatch" };
        throw error;
    }
    if (observed === null) return { state: "absent" };
    if (
        expected === null ||
        !matchesPrivateApiArtifactIdentity(expected, stableIdentity(observed.identity, observed.volumeUuid))
    ) {
        return { state: "mismatch" };
    }
    if (kind === "handshake" && (!("sha256" in expected) || expected.sha256 !== observed.sha256)) {
        return { state: "mismatch" };
    }
    return { state: "exact", observation: observed };
}

function removeExactArtifact(
    targetPath: string,
    kind: ArtifactKind,
    expected: PrivateApiArtifactIdentity | PrivateApiHandshakeIdentity,
    resolveVolume: PrivateApiVolumeResolver
): ArtifactInspection {
    const admitted = inspectArtifact(targetPath, kind, expected, resolveVolume);
    if (admitted.state !== "exact") return admitted;

    const parent = openPinnedParent(targetPath);
    try {
        const immediate = inspectArtifact(targetPath, kind, expected, resolveVolume);
        if (
            immediate.state !== "exact" ||
            !sameImmediate(admitted.observation.identity, immediate.observation.identity)
        ) {
            return immediate.state === "absent" ? immediate : { state: "mismatch" };
        }
        assertPinnedParent(targetPath, parent.fd, parent.identity);
        try {
            // One unlink attempt only. Retrying after an ambiguous syscall could remove a later
            // same-user replacement at the fixed generic pathname.
            fs.unlinkSync(targetPath);
        } catch (error) {
            const afterError = inspectArtifact(targetPath, kind, expected, resolveVolume);
            if (afterError.state === "exact") throw error;
            return afterError;
        }
        // An unlink that completed but cannot be flushed is still an incomplete durable cleanup.
        // Surface it so strict shutdown retains the receipt and refuses privacy erasure.
        fs.fsyncSync(parent.fd);
        assertPinnedParent(targetPath, parent.fd, parent.identity);
        return inspectArtifact(targetPath, kind, expected, resolveVolume);
    } finally {
        fs.closeSync(parent.fd);
    }
}

function receiptsEqual(left: PrivateApiOwnershipReceipt, right: PrivateApiOwnershipReceipt): boolean {
    return serializePrivateApiOwnershipReceipt(left) === serializePrivateApiOwnershipReceipt(right);
}

/**
 * Owns the two fixed shared artifacts for one role without ever treating a persisted pathname as
 * authority. Every shared-path delete is admitted by exact receipt metadata and current bytes.
 */
export class PrivateApiArtifactOwnership {
    readonly #role: PrivateApiOwnershipRole;
    readonly #socketPath: string;
    readonly #handshakeFilePath: string;
    readonly #receiptDirectory: OwnerOnlyDirectory;
    readonly #receiptFileName: string;
    readonly #createVolumeResolver: () => PrivateApiVolumeResolver;
    #activeReceipt: PrivateApiOwnershipReceipt | null = null;

    constructor(options: PrivateApiArtifactOwnershipOptions) {
        this.#role = options.role;
        this.#socketPath = exactAbsolutePath(options.socketPath);
        this.#handshakeFilePath = exactAbsolutePath(options.handshakeFilePath);
        this.#createVolumeResolver = options.createVolumeResolver ?? createPrivateApiVolumeResolver;
        if (this.#socketPath === this.#handshakeFilePath) {
            throw new Error("private API artifact paths must be distinct");
        }
        this.#receiptDirectory = ensureOwnerOnlyDirectory(exactAbsolutePath(options.receiptRoot));
        this.#receiptFileName = `${this.#role}.json`;
    }

    /** Inspect both generic paths before deleting either. Any conflict preserves both. */
    prepareForStart(): void {
        const resolveVolume = this.#createVolumeResolver();
        ensureOwnerOnlyDirectory(path.dirname(this.#handshakeFilePath));
        const prior = this.#readReceipt();
        const socket = inspectArtifact(this.#socketPath, "socket", prior?.receipt.socket ?? null, resolveVolume);
        const handshake = inspectArtifact(
            this.#handshakeFilePath,
            "handshake",
            prior?.receipt.handshake ?? null,
            resolveVolume
        );
        if (socket.state === "mismatch" || handshake.state === "mismatch") {
            throw new PrivateApiArtifactOwnershipConflictError();
        }

        if (handshake.state === "exact" && prior?.receipt.handshake) {
            const removed = removeExactArtifact(
                this.#handshakeFilePath,
                "handshake",
                prior.receipt.handshake,
                resolveVolume
            );
            if (removed.state === "exact") throw new PrivateApiArtifactCleanupError();
        }
        if (socket.state === "exact" && prior) {
            const removed = removeExactArtifact(this.#socketPath, "socket", prior.receipt.socket, resolveVolume);
            if (removed.state === "exact") throw new PrivateApiArtifactCleanupError();
        }
        if (
            inspectArtifact(this.#socketPath, "socket", null, resolveVolume).state !== "absent" ||
            inspectArtifact(this.#handshakeFilePath, "handshake", null, resolveVolume).state !== "absent"
        ) {
            throw new PrivateApiArtifactOwnershipConflictError();
        }
        if (prior) this.#removeExactReceipt(prior);
        this.#activeReceipt = null;
    }

    /** Publish durable socket-only ownership immediately after listen + chmod succeeds. */
    publishSocketOwnership(): void {
        const resolveVolume = this.#createVolumeResolver();
        const socket = captureArtifact(this.#socketPath, "socket", resolveVolume);
        if (!socket) throw new Error("private API listener socket is missing");
        if (!socket.volumeUuid) throw new Error("private API listener volume identity is unavailable");
        const receipt: PrivateApiOwnershipReceipt = {
            version: PRIVATE_API_OWNERSHIP_RECEIPT_VERSION,
            role: this.#role,
            socket: stableIdentity(socket.identity, socket.volumeUuid),
            handshake: null
        };
        this.#activeReceipt = receipt;
        this.#writeReceipt(receipt, null);
    }

    /** Exclusively commit canonical rendezvous bytes, then extend the receipt with its exact hash. */
    publishHandshake(contents: string): void {
        const resolveVolume = this.#createVolumeResolver();
        const socketReceipt = this.#activeReceipt;
        if (
            !socketReceipt ||
            socketReceipt.handshake !== null ||
            inspectArtifact(this.#socketPath, "socket", socketReceipt.socket, resolveVolume).state !== "exact"
        ) {
            throw new Error("private API socket ownership is unavailable");
        }
        const encoded = Buffer.from(contents, "utf8");
        if (encoded.byteLength > MAX_HANDSHAKE_BYTES) {
            throw new Error("private API handshake is too large");
        }
        const directory = ensureOwnerOnlyDirectory(path.dirname(this.#handshakeFilePath));
        const handshakeVolumeUuid = resolveVolume(directory.path, directory.identity.dev);
        assertOwnerOnlyDirectory(directory);
        if (!handshakeVolumeUuid) throw new Error("private API handshake volume identity is unavailable");
        writeOwnerOnlyFileExclusive(directory, path.basename(this.#handshakeFilePath), encoded);
        const observed = captureArtifact(this.#handshakeFilePath, "handshake", resolveVolume);
        if (!observed?.sha256) throw new Error("private API handshake ownership is unavailable");
        if (observed.volumeUuid !== handshakeVolumeUuid) {
            throw new Error("private API handshake volume identity changed");
        }
        const handshake: PrivateApiHandshakeIdentity = {
            ...stableIdentity(observed.identity, observed.volumeUuid),
            sha256: observed.sha256
        };
        const fullReceipt: PrivateApiOwnershipReceipt = {
            ...socketReceipt,
            handshake
        };
        // Retain the exact in-memory authority before the durable extension. If that write fails,
        // this generation can still remove only the handshake it just created during unwind.
        this.#activeReceipt = fullReceipt;
        this.#writeReceipt(fullReceipt, socketReceipt);
    }

    /** True only while the fixed socket path still names this generation's receipted listener. */
    ownsListeningSocket(): boolean {
        const expected = this.#activeReceipt?.socket;
        if (expected === undefined) return false;
        try {
            // This is a frequent live health check, not durable reboot recovery. Keep the
            // publication's strict current-device binding without spawning volume probes.
            const { volumeUuid: _volumeUuid, ...liveIdentity } = expected;
            return inspectArtifact(this.#socketPath, "socket", liveIdentity, () => undefined).state === "exact";
        } catch {
            return false;
        }
    }

    /**
     * Remove only exact current artifacts. Replacements are preserved. The private receipt is
     * cleared only after BOTH shared paths are positively absent, including unreceipted paths.
     */
    removeOwnedArtifacts(): void {
        let expected = this.#activeReceipt;
        let diskReceipt: ReceiptObservation | null;
        try {
            const resolveVolume = this.#createVolumeResolver();
            diskReceipt = this.#readReceipt();
            expected ??= diskReceipt?.receipt ?? null;
            if (!expected) return;

            const handshake = expected.handshake;
            const initialHandshake = inspectArtifact(this.#handshakeFilePath, "handshake", handshake, resolveVolume);
            const initialSocket = inspectArtifact(this.#socketPath, "socket", expected.socket, resolveVolume);
            if (initialHandshake.state === "mismatch" || initialSocket.state === "mismatch") {
                throw new PrivateApiArtifactCleanupError(new PrivateApiArtifactOwnershipConflictError());
            }
            if (handshake && initialHandshake.state === "exact") {
                removeExactArtifact(this.#handshakeFilePath, "handshake", handshake, resolveVolume);
            }
            if (initialSocket.state === "exact") {
                removeExactArtifact(this.#socketPath, "socket", expected.socket, resolveVolume);
            }

            if (
                inspectArtifact(this.#socketPath, "socket", expected.socket, resolveVolume).state !== "absent" ||
                inspectArtifact(this.#handshakeFilePath, "handshake", handshake, resolveVolume).state !== "absent"
            ) {
                throw new PrivateApiArtifactCleanupError();
            }

            // Re-read because the in-memory full receipt can be newer than a failed socket-only
            // disk publish. Clear whatever exact receipt remains only when BOTH shared paths are
            // still positively absent; a null handshake receipt cannot excuse an unknown file.
            diskReceipt = this.#readReceipt();
            if (diskReceipt) {
                if (
                    inspectArtifact(this.#socketPath, "socket", null, resolveVolume).state !== "absent" ||
                    inspectArtifact(this.#handshakeFilePath, "handshake", null, resolveVolume).state !== "absent"
                ) {
                    throw new PrivateApiArtifactCleanupError(new PrivateApiArtifactOwnershipConflictError());
                }
                this.#removeExactReceipt(diskReceipt);
            }
            this.#activeReceipt = null;
        } catch (error) {
            throw error instanceof PrivateApiArtifactCleanupError ? error : new PrivateApiArtifactCleanupError(error);
        }
    }

    #readReceipt(): ReceiptObservation | null {
        assertOwnerOnlyDirectory(this.#receiptDirectory);
        const receiptPath = path.join(this.#receiptDirectory.path, this.#receiptFileName);
        let initialStats: fs.BigIntStats;
        try {
            initialStats = fs.lstatSync(receiptPath, { bigint: true });
        } catch (error) {
            if (isErrno(error, "ENOENT")) return null;
            throw error;
        }
        const initial = immediateIdentity(initialStats);
        assertCurrentOwner(initial);
        if (
            !initialStats.isFile() ||
            initialStats.isSymbolicLink() ||
            initialStats.nlink !== 1n ||
            (initialStats.mode & 0o777n) !== BigInt(FILE_MODE) ||
            initialStats.size > BigInt(PRIVATE_API_OWNERSHIP_RECEIPT_MAX_BYTES)
        ) {
            throw new PrivateApiArtifactOwnershipConflictError();
        }
        if (typeof fs.constants.O_NONBLOCK !== "number") {
            throw new Error("O_NONBLOCK is required for private API artifact ownership");
        }
        const fd = fs.openSync(receiptPath, noFollowFlags(fs.constants.O_RDONLY | fs.constants.O_NONBLOCK));
        try {
            const descriptorStats = fs.fstatSync(fd, { bigint: true });
            if (!sameImmediate(initial, immediateIdentity(descriptorStats))) {
                throw new PrivateApiArtifactOwnershipConflictError();
            }
            const contents = readFileDescriptorBufferBounded(fd, PRIVATE_API_OWNERSHIP_RECEIPT_MAX_BYTES).toString(
                "utf8"
            );
            const descriptorAfter = fs.fstatSync(fd, { bigint: true });
            const pathAfter = fs.lstatSync(receiptPath, { bigint: true });
            if (
                !sameImmediate(initial, immediateIdentity(descriptorAfter)) ||
                !sameImmediate(initial, immediateIdentity(pathAfter))
            ) {
                throw new PrivateApiArtifactOwnershipConflictError();
            }
            assertOwnerOnlyDirectory(this.#receiptDirectory);
            const receipt = parsePrivateApiOwnershipReceiptJson(contents, this.#role);
            if (!receipt) throw new PrivateApiArtifactOwnershipConflictError();
            return { receipt, serialized: contents, identity: initial };
        } finally {
            fs.closeSync(fd);
        }
    }

    #writeReceipt(receipt: PrivateApiOwnershipReceipt, expectedPrior: PrivateApiOwnershipReceipt | null): void {
        const prior = this.#readReceipt();
        if (
            (expectedPrior === null && prior !== null) ||
            (expectedPrior !== null && (prior === null || !receiptsEqual(expectedPrior, prior.receipt)))
        ) {
            throw new PrivateApiArtifactOwnershipConflictError();
        }
        writeOwnerOnlyFileAtomic(
            this.#receiptDirectory,
            this.#receiptFileName,
            serializePrivateApiOwnershipReceipt(receipt)
        );
        const published = this.#readReceipt();
        if (!published || !receiptsEqual(receipt, published.receipt)) {
            throw new Error("private API ownership receipt publish could not be confirmed");
        }
    }

    #removeExactReceipt(expected: ReceiptObservation): void {
        const current = this.#readReceipt();
        if (
            !current ||
            current.serialized !== expected.serialized ||
            !sameImmediate(current.identity, expected.identity)
        ) {
            throw new PrivateApiArtifactOwnershipConflictError();
        }
        const receiptPath = path.join(this.#receiptDirectory.path, this.#receiptFileName);
        try {
            fs.unlinkSync(receiptPath);
            fsyncOwnerOnlyDirectory(this.#receiptDirectory);
        } catch (error) {
            const after = this.#readReceipt();
            if (after !== null) throw error;
        }
        if (this.#readReceipt() !== null) throw new PrivateApiArtifactOwnershipConflictError();
    }
}
