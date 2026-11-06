import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { PrivateApiOwnershipRole } from "@bluebubbles/admin-contract";
import { ensureOwnerOnlyDirectory } from "../core/ownerOnlyFs";

/** A probe that neither connects nor fails within this time is treated as live, so nothing is deleted. */
const PROBE_TIMEOUT_MS = 2_000;
const CONFLICT_MESSAGE = "the private API socket path is held by another process or by something that is not a socket";

export interface PrivateApiArtifactOwnershipOptions {
    /**
     * Where Gator versions before 2.0.52 kept ownership receipts as `<root>/<role>.json`. Receipts
     * are retired: this role's leftover file is removed at start and the folder is never created.
     */
    readonly receiptRoot: string;
    readonly role: PrivateApiOwnershipRole;
    readonly socketPath: string;
    /**
     * Where older Gator versions wrote the retired handshake file. Gator never reads, writes or
     * deletes it now; it only keeps that file's folder present and owner-only.
     */
    readonly handshakeFilePath: string;
}

/** Another process is listening at the socket path, or the entry there is not a socket at all. */
export class PrivateApiArtifactOwnershipConflictError extends Error {
    constructor() {
        super(CONFLICT_MESSAGE);
        this.name = "PrivateApiArtifactOwnershipConflictError";
    }
}

function isErrno(error: unknown, code: string): boolean {
    return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === code;
}

function unlinkIfPresent(filePath: string): void {
    try {
        fs.unlinkSync(filePath);
    } catch (error) {
        if (!isErrno(error, "ENOENT")) throw error;
    }
}

/**
 * One connect attempt tells a live listener from a stale socket file: a listener accepts, a stale
 * file answers ECONNREFUSED. The probe sends nothing and closes as soon as it knows.
 */
function isSocketLive(socketPath: string): Promise<boolean> {
    return new Promise((resolve, reject) => {
        const socket = net.connect(socketPath);
        socket.setTimeout(PROBE_TIMEOUT_MS);
        socket.once("connect", () => {
            socket.destroy();
            resolve(true);
        });
        socket.once("timeout", () => {
            socket.destroy();
            resolve(true);
        });
        socket.once("error", error => {
            if (isErrno(error, "ECONNREFUSED") || isErrno(error, "ENOENT")) resolve(false);
            else reject(error);
        });
    });
}

/**
 * Clears the fixed helper socket path for one role before its listener binds, and refuses to start
 * while another process is listening there. Same-user processes are not treated as an adversary:
 * there is no ownership proof, only the question "is anything alive at this path?".
 */
export class PrivateApiArtifactOwnership {
    readonly #socketPath: string;
    readonly #handshakeFilePath: string;
    readonly #retiredReceiptPath: string;
    #listening = false;

    constructor(options: PrivateApiArtifactOwnershipOptions) {
        this.#socketPath = options.socketPath;
        this.#handshakeFilePath = options.handshakeFilePath;
        this.#retiredReceiptPath = path.join(options.receiptRoot, `${options.role}.json`);
    }

    /** Remove a stale socket left by an earlier run; fail while another process holds the path. */
    async prepareForStart(): Promise<void> {
        // Keep the shared helper folder present and owner-only, as every earlier build did.
        ensureOwnerOnlyDirectory(path.dirname(this.#handshakeFilePath));
        unlinkIfPresent(this.#retiredReceiptPath);
        let entry: fs.Stats;
        try {
            entry = fs.lstatSync(this.#socketPath);
        } catch (error) {
            if (isErrno(error, "ENOENT")) return;
            throw error;
        }
        // lstat does not follow links, so a symlink here is "not a socket": it is never followed,
        // probed or deleted, and neither is a regular file or a folder.
        if (!entry.isSocket() || (await isSocketLive(this.#socketPath))) {
            throw new PrivateApiArtifactOwnershipConflictError();
        }
        unlinkIfPresent(this.#socketPath);
    }

    /** Record that this generation's listener is bound at the socket path (after listen + chmod). */
    publishSocketOwnership(): void {
        this.#listening = true;
    }

    /** True while this generation's listener is published and its socket file is still at the path. */
    ownsListeningSocket(): boolean {
        if (!this.#listening) return false;
        try {
            return fs.lstatSync(this.#socketPath).isSocket();
        } catch {
            return false;
        }
    }

    /**
     * Nothing is left on disk to remove: the transport closes its listener first, and Node's
     * server.close() unlinks the socket path. Only the published state is cleared.
     */
    removeOwnedArtifacts(): void {
        this.#listening = false;
    }
}
