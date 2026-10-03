import path from "node:path";
import { types as utilTypes } from "node:util";
import {
    ensureOwnerOnlyDirectory,
    readOwnerOnlyFileBuffer,
    writeOwnerOnlyFileAtomic,
    type OwnerOnlyDirectory
} from "../core/ownerOnlyFs";

/** Only authority fingerprints and positions belong here, never cursor keys or message data. */
export interface MessageStateWitnessAnchor {
    readonly ledgerEpoch: string;
    readonly providerEpoch: string;
    readonly head: string;
    readonly headHash: string;
    readonly prunedThrough: string;
    readonly cursorKeyHash: string;
    readonly sourceIdentityHash: string;
}

export interface MessageStateWitnessAdapter {
    read(): MessageStateWitnessAnchor | null;
    commit(anchor: MessageStateWitnessAnchor): void;
}

export const MAX_MESSAGE_STATE_WITNESS_BYTES = 1024;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const DECIMAL_INT64 = /^(?:0|[1-9][0-9]{0,18})$/;
const MAX_INT64 = 9223372036854775807n;
const ANCHOR_KEYS = [
    "ledgerEpoch", "providerEpoch", "head", "headHash", "prunedThrough", "cursorKeyHash",
    "sourceIdentityHash"
] as const;

function copyAnchor(value: unknown): MessageStateWitnessAnchor | null {
    if (typeof value !== "object" || value === null || utilTypes.isProxy(value)) return null;
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return null;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    if (Reflect.ownKeys(descriptors).length !== ANCHOR_KEYS.length) return null;
    const result = {} as Record<typeof ANCHOR_KEYS[number], string>;
    for (const key of ANCHOR_KEYS) {
        const descriptor = descriptors[key];
        if (descriptor === undefined || !("value" in descriptor) || typeof descriptor.value !== "string") {
            return null;
        }
        result[key] = descriptor.value;
    }
    if (
        !UUID_V4.test(result.ledgerEpoch) || !UUID_V4.test(result.providerEpoch) ||
        !SHA256.test(result.headHash) || !SHA256.test(result.cursorKeyHash) ||
        !SHA256.test(result.sourceIdentityHash) ||
        !DECIMAL_INT64.test(result.head) || !DECIMAL_INT64.test(result.prunedThrough) ||
        BigInt(result.head) > MAX_INT64 || BigInt(result.prunedThrough) > BigInt(result.head)
    ) return null;
    return result;
}

function encode(anchor: MessageStateWitnessAnchor): string {
    return `${JSON.stringify({ version: 1, ...anchor })}\n`;
}

/**
 * Independent evidence of the last published database state. Keep this file outside config.db
 * backups and put its dedicated directory in the host's backup exclusion roots. The host backup
 * excluder is best-effort: a known whole-profile restore must explicitly discard this witness.
 * Restoring both this file and the database together cannot be detected by these two copies alone.
 *
 * The ledger compares ALL fields at startup; even a witness behind the database requires repair.
 * After each SQL commit it must commit this witness before publishing events or returning progress.
 * Any write error (including an uncertain post-rename outcome) must quarantine that ledger instance.
 */
export class MessageStateWitness implements MessageStateWitnessAdapter {
    private readonly directoryPath: string;
    private readonly fileName: string;
    private directory: OwnerOnlyDirectory | null = null;

    constructor(filePath: string) {
        const absolutePath = path.resolve(filePath);
        this.directoryPath = path.dirname(absolutePath);
        this.fileName = path.basename(absolutePath);
    }

    private prepareDirectory(): OwnerOnlyDirectory {
        this.directory ??= ensureOwnerOnlyDirectory(this.directoryPath);
        return this.directory;
    }

    read(): MessageStateWitnessAnchor | null {
        // I/O, unsafe path, and oversized-file failures propagate. They must not become a new,
        // apparently successful authority while the independent persistence location is unusable.
        const contents = readOwnerOnlyFileBuffer(
            this.prepareDirectory(), this.fileName, MAX_MESSAGE_STATE_WITNESS_BYTES
        );
        if (contents === null) return null;
        let value: unknown;
        try {
            value = JSON.parse(contents.toString("utf8"));
        } catch {
            return null;
        }
        if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
        const envelope = value as Record<string, unknown>;
        if (envelope["version"] !== 1) return null;
        delete envelope["version"];
        const anchor = copyAnchor(envelope);
        // Exact encoding also rejects duplicate keys, noncanonical UTF-8, and ambiguous envelopes.
        if (anchor === null || !contents.equals(Buffer.from(encode(anchor), "utf8"))) return null;
        return anchor;
    }

    commit(anchor: MessageStateWitnessAnchor): void {
        // Clone before serializing: caller accessors, proxies, or toJSON hooks gain no authority.
        const canonical = copyAnchor(anchor);
        if (canonical === null) throw new Error("Invalid message state witness anchor");
        writeOwnerOnlyFileAtomic(this.prepareDirectory(), this.fileName, encode(canonical));
    }
}
