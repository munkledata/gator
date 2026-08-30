import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import {
    PRIVATE_API_OWNERSHIP_RECEIPT_MAX_BYTES,
    PRIVATE_API_OWNERSHIP_RECEIPT_VERSION,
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

function stableIdentity(identity: ImmediateIdentity): PrivateApiArtifactIdentity {
    return {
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

function sameStable(expected: PrivateApiArtifactIdentity, actual: ImmediateIdentity): boolean {
    return (
        expected.dev === actual.dev.toString(10) &&
        expected.ino === actual.ino.toString(10) &&
        expected.uid === actual.uid.toString(10) &&
        expected.mode === actual.mode.toString(10) &&
        expected.nlink === actual.nlink.toString(10) &&
        expected.size === actual.size.toString(10) &&
        expected.birthtimeNs === actual.birthtimeNs.toString(10)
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

function captureArtifact(targetPath: string, kind: ArtifactKind): ArtifactObservation | null {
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
        return { identity: initial, ...(sha256 === undefined ? {} : { sha256 }) };
    } finally {
        if (fileFd !== undefined) fs.closeSync(fileFd);
        fs.closeSync(parent.fd);
    }
}

function inspectArtifact(
    targetPath: string,
    kind: ArtifactKind,
    expected: PrivateApiArtifactIdentity | PrivateApiHandshakeIdentity | null
): ArtifactInspection {
    let observed: ArtifactObservation | null;
    try {
        observed = captureArtifact(targetPath, kind);
    } catch (error) {
        if (error instanceof PrivateApiArtifactMismatchError) return { state: "mismatch" };
        throw error;
    }
    if (observed === null) return { state: "absent" };
    if (expected === null || !sameStable(expected, observed.identity)) {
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
    expected: PrivateApiArtifactIdentity | PrivateApiHandshakeIdentity
): ArtifactInspection {
    const admitted = inspectArtifact(targetPath, kind, expected);
    if (admitted.state !== "exact") return admitted;

    const parent = openPinnedParent(targetPath);
    try {
        const immediate = inspectArtifact(targetPath, kind, expected);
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
            const afterError = inspectArtifact(targetPath, kind, expected);
            if (afterError.state === "exact") throw error;
            return afterError;
        }
        // An unlink that completed but cannot be flushed is still an incomplete durable cleanup.
        // Surface it so strict shutdown retains the receipt and refuses privacy erasure.
        fs.fsyncSync(parent.fd);
        assertPinnedParent(targetPath, parent.fd, parent.identity);
        return inspectArtifact(targetPath, kind, expected);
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
    #activeReceipt: PrivateApiOwnershipReceipt | null = null;

    constructor(options: PrivateApiArtifactOwnershipOptions) {
        this.#role = options.role;
        this.#socketPath = exactAbsolutePath(options.socketPath);
        this.#handshakeFilePath = exactAbsolutePath(options.handshakeFilePath);
        if (this.#socketPath === this.#handshakeFilePath) {
            throw new Error("private API artifact paths must be distinct");
        }
        this.#receiptDirectory = ensureOwnerOnlyDirectory(exactAbsolutePath(options.receiptRoot));
        this.#receiptFileName = `${this.#role}.json`;
    }

    /** Inspect both generic paths before deleting either. Any conflict preserves both. */
    prepareForStart(): void {
        ensureOwnerOnlyDirectory(path.dirname(this.#handshakeFilePath));
        const prior = this.#readReceipt();
        const socket = inspectArtifact(this.#socketPath, "socket", prior?.receipt.socket ?? null);
        const handshake = inspectArtifact(this.#handshakeFilePath, "handshake", prior?.receipt.handshake ?? null);
        if (socket.state === "mismatch" || handshake.state === "mismatch") {
            throw new PrivateApiArtifactOwnershipConflictError();
        }

        if (handshake.state === "exact" && prior?.receipt.handshake) {
            const removed = removeExactArtifact(this.#handshakeFilePath, "handshake", prior.receipt.handshake);
            if (removed.state === "exact") throw new PrivateApiArtifactCleanupError();
        }
        if (socket.state === "exact" && prior) {
            const removed = removeExactArtifact(this.#socketPath, "socket", prior.receipt.socket);
            if (removed.state === "exact") throw new PrivateApiArtifactCleanupError();
        }
        if (
            inspectArtifact(this.#socketPath, "socket", null).state !== "absent" ||
            inspectArtifact(this.#handshakeFilePath, "handshake", null).state !== "absent"
        ) {
            throw new PrivateApiArtifactOwnershipConflictError();
        }
        if (prior) this.#removeExactReceipt(prior);
        this.#activeReceipt = null;
    }

    /** Publish durable socket-only ownership immediately after listen + chmod succeeds. */
    publishSocketOwnership(): void {
        const socket = captureArtifact(this.#socketPath, "socket");
        if (!socket) throw new Error("private API listener socket is missing");
        const receipt: PrivateApiOwnershipReceipt = {
            version: PRIVATE_API_OWNERSHIP_RECEIPT_VERSION,
            role: this.#role,
            socket: stableIdentity(socket.identity),
            handshake: null
        };
        this.#activeReceipt = receipt;
        this.#writeReceipt(receipt, null);
    }

    /** Exclusively commit canonical rendezvous bytes, then extend the receipt with its exact hash. */
    publishHandshake(contents: string): void {
        const socketReceipt = this.#activeReceipt;
        if (!socketReceipt || socketReceipt.handshake !== null || !this.ownsListeningSocket()) {
            throw new Error("private API socket ownership is unavailable");
        }
        const encoded = Buffer.from(contents, "utf8");
        if (encoded.byteLength > MAX_HANDSHAKE_BYTES) {
            throw new Error("private API handshake is too large");
        }
        const directory = ensureOwnerOnlyDirectory(path.dirname(this.#handshakeFilePath));
        writeOwnerOnlyFileExclusive(directory, path.basename(this.#handshakeFilePath), encoded);
        const observed = captureArtifact(this.#handshakeFilePath, "handshake");
        if (!observed?.sha256) throw new Error("private API handshake ownership is unavailable");
        const handshake: PrivateApiHandshakeIdentity = {
            ...stableIdentity(observed.identity),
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
            return inspectArtifact(this.#socketPath, "socket", expected).state === "exact";
        } catch {
            return false;
        }
    }

    /**
     * Remove only exact current artifacts. Replacements are preserved. The private receipt is
     * cleared only after every artifact it records is absent or proven to be a replacement.
     */
    removeOwnedArtifacts(): void {
        let expected = this.#activeReceipt;
        let diskReceipt: ReceiptObservation | null;
        try {
            diskReceipt = this.#readReceipt();
            expected ??= diskReceipt?.receipt ?? null;
            if (!expected) return;

            const handshake = expected.handshake;
            if (handshake && inspectArtifact(this.#handshakeFilePath, "handshake", handshake).state === "exact") {
                removeExactArtifact(this.#handshakeFilePath, "handshake", handshake);
            }
            if (inspectArtifact(this.#socketPath, "socket", expected.socket).state === "exact") {
                removeExactArtifact(this.#socketPath, "socket", expected.socket);
            }

            if (
                inspectArtifact(this.#socketPath, "socket", expected.socket).state === "exact" ||
                (handshake && inspectArtifact(this.#handshakeFilePath, "handshake", handshake).state === "exact")
            ) {
                throw new PrivateApiArtifactCleanupError();
            }

            // Re-read because the in-memory full receipt can be newer than a failed socket-only
            // disk publish. Clear whatever exact receipt remains only when its own artifacts are
            // now absent or replacements.
            diskReceipt = this.#readReceipt();
            if (diskReceipt) {
                const diskHandshake = diskReceipt.receipt.handshake;
                if (
                    inspectArtifact(this.#socketPath, "socket", diskReceipt.receipt.socket).state !== "exact" &&
                    (!diskHandshake ||
                        inspectArtifact(this.#handshakeFilePath, "handshake", diskHandshake).state !== "exact")
                ) {
                    this.#removeExactReceipt(diskReceipt);
                }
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
