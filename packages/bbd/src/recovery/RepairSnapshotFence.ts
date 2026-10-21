import { randomUUID } from "node:crypto";
import type { MessageStateIdentityV1, ProviderRepairResultV2 } from "@bluebubbles/protocol";
import { MessageStateError } from "../data/config-db/MessageStateStore";

const DEFAULT_TTL_MS = 2 * 60 * 60 * 1000;
const DEFAULT_MAX_ACTIVE = 64;
const DEFAULT_MAX_ACTIVE_PER_OWNER = 4;

export const REPAIR_SNAPSHOT_CHANGED_MESSAGE = "server data changed while repair was running";
export const REPAIR_SNAPSHOT_INVALID_MESSAGE = "repair snapshot token is invalid or expired";
export const REPAIR_SNAPSHOT_UNBOUND_MESSAGE = "repair snapshot did not bind any crawl pages";
export const REPAIR_SNAPSHOT_RCS_MESSAGE = "full repair snapshot is unavailable while RCS is enabled";
export const REPAIR_SNAPSHOT_UNAVAILABLE_MESSAGE = "chat database is unavailable for full repair";
export const REPAIR_SNAPSHOT_CAPACITY_MESSAGE = "too many full repair snapshots are already active";

export type RepairSnapshotErrorType =
    | "repair_snapshot_changed"
    | "repair_snapshot_invalid"
    | "repair_snapshot_unbound"
    | "repair_snapshot_rcs_active"
    | "repair_snapshot_unavailable"
    | "repair_snapshot_capacity";

export class RepairSnapshotError extends Error {
    constructor(
        readonly status: 409 | 503,
        readonly type: RepairSnapshotErrorType,
        message: string,
        cause?: unknown
    ) {
        super(message, cause === undefined ? undefined : { cause });
        this.name = "RepairSnapshotError";
    }
}

/** Translate only an Apple chat.db read failure into the reviewed repair-source response. */
export function readRepairSnapshotSource<T>(read: () => T): T {
    try {
        return read();
    } catch (error) {
        if (error instanceof RepairSnapshotError) throw error;
        throw new RepairSnapshotError(
            503,
            "repair_snapshot_unavailable",
            REPAIR_SNAPSHOT_UNAVAILABLE_MESSAGE,
            error
        );
    }
}

/** Keep known synchronization-unavailable outcomes inside the repair endpoint's typed contract. */
function readMessageStateForRepair<T>(read: () => T): T {
    try { return read(); }
    catch (error) {
        if (error instanceof MessageStateError && error.status === 503) {
            throw new RepairSnapshotError(503, "repair_snapshot_unavailable", REPAIR_SNAPSHOT_UNAVAILABLE_MESSAGE, error);
        }
        if (error instanceof MessageStateError && error.status === 409) {
            throw new RepairSnapshotError(409, "repair_snapshot_changed", REPAIR_SNAPSHOT_CHANGED_MESSAGE, error);
        }
        throw error;
    }
}

export interface RepairSnapshotConfigAuthority {
    readonly generation: string;
    readonly revision: number;
}

export interface RepairSnapshotDeletionAuthority {
    readonly epoch: string;
    readonly head: bigint;
}

export interface RepairSnapshotFenceOptions {
    readonly chatDatabaseAvailable: () => boolean;
    readonly readChatDataVersion: () => number;
    readonly readConfigAuthority: () => RepairSnapshotConfigAuthority;
    readonly prepareDeletionLedger: () => void;
    readonly readDeletionAuthority: () => RepairSnapshotDeletionAuthority;
    readonly readRcsEnabled: () => boolean;
    readonly messageState?: {
        prepare(): void;
        authority(): Omit<MessageStateIdentityV1, "provider"> & { head: string; headHash: string };
        checkpoint(owner: string): string;
    };
    readonly now?: () => number;
    readonly generateToken?: () => string;
    readonly ttlMs?: number;
    readonly maxActive?: number;
    readonly maxActivePerOwner?: number;
}

interface RepairSnapshotStamp {
    readonly chatDataVersion: number;
    readonly configGeneration: string;
    readonly configRevision: number;
    readonly deletionEpoch: string;
    readonly deletionHead: bigint;
    readonly messageState?: Omit<MessageStateIdentityV1, "provider"> & { head: string; headHash: string };
}

interface RepairSnapshotLease {
    readonly owner: string;
    readonly expiresAt: number;
    readonly stamp: RepairSnapshotStamp;
    pageCount: number;
    pagesInFlight: number;
    readonly provider?: "imessage";
    readonly checkpoint?: string;
}

function positiveSafeInteger(value: number, label: string): number {
    if (!Number.isSafeInteger(value) || value <= 0) {
        throw new RangeError(`${label} must be a positive safe integer`);
    }
    return value;
}

function sameStamp(left: RepairSnapshotStamp, right: RepairSnapshotStamp): boolean {
    return (
        left.chatDataVersion === right.chatDataVersion &&
        left.configGeneration === right.configGeneration &&
        left.configRevision === right.configRevision &&
        left.deletionEpoch === right.deletionEpoch &&
        left.deletionHead === right.deletionHead &&
        left.messageState?.ledgerEpoch === right.messageState?.ledgerEpoch &&
        left.messageState?.providerEpoch === right.messageState?.providerEpoch &&
        left.messageState?.head === right.messageState?.head &&
        left.messageState?.headHash === right.messageState?.headHash
    );
}

function sameBaseStamp(left: RepairSnapshotStamp, right: RepairSnapshotStamp): boolean {
    return (
        left.chatDataVersion === right.chatDataVersion &&
        left.configGeneration === right.configGeneration &&
        left.configRevision === right.configRevision
    );
}

/**
 * Short-lived proof that the read-only Apple Messages database did not change during a repair.
 *
 * The app begins a lease before its offset crawl and consumes it only after the final page. The
 * same long-lived read-only SQLite connection supplies both `PRAGMA data_version` reads, so any
 * commit by Messages.app changes the stamp. Config authority is included because enabling RCS
 * changes the merged read universe. RCS repair is deliberately refused until its separate cache
 * can expose an equally complete mutation stamp.
 */
export class RepairSnapshotFence {
    readonly #leases = new Map<string, RepairSnapshotLease>();
    readonly #chatDatabaseAvailable: () => boolean;
    readonly #readChatDataVersion: () => number;
    readonly #readConfigAuthority: () => RepairSnapshotConfigAuthority;
    readonly #prepareDeletionLedger: () => void;
    readonly #readDeletionAuthority: () => RepairSnapshotDeletionAuthority;
    readonly #readRcsEnabled: () => boolean;
    readonly #messageState: RepairSnapshotFenceOptions["messageState"];
    readonly #now: () => number;
    readonly #generateToken: () => string;
    readonly #ttlMs: number;
    readonly #maxActive: number;
    readonly #maxActivePerOwner: number;

    constructor(options: RepairSnapshotFenceOptions) {
        this.#chatDatabaseAvailable = options.chatDatabaseAvailable;
        this.#readChatDataVersion = options.readChatDataVersion;
        this.#readConfigAuthority = options.readConfigAuthority;
        this.#prepareDeletionLedger = options.prepareDeletionLedger;
        this.#readDeletionAuthority = options.readDeletionAuthority;
        this.#readRcsEnabled = options.readRcsEnabled;
        this.#messageState = options.messageState;
        this.#now = options.now ?? Date.now;
        this.#generateToken = options.generateToken ?? randomUUID;
        this.#ttlMs = positiveSafeInteger(options.ttlMs ?? DEFAULT_TTL_MS, "repair snapshot ttlMs");
        this.#maxActive = positiveSafeInteger(options.maxActive ?? DEFAULT_MAX_ACTIVE, "repair snapshot maxActive");
        this.#maxActivePerOwner = positiveSafeInteger(
            options.maxActivePerOwner ?? DEFAULT_MAX_ACTIVE_PER_OWNER,
            "repair snapshot maxActivePerOwner"
        );
    }

    begin(owner: string): { token: string; expiresAt: number } {
        return this.#begin(owner);
    }

    beginProvider(owner: string): Extract<ProviderRepairResultV2, { action: "begin" }> {
        const result = this.#begin(owner, "imessage");
        const lease = this.#leases.get(result.token)!;
        const identity = lease.stamp.messageState!;
        return {
            version: 2, action: "begin", provider: "imessage", ...result,
            ledgerEpoch: identity.ledgerEpoch, providerEpoch: identity.providerEpoch,
            checkpoint: lease.checkpoint!, sequence: identity.head
        };
    }

    #begin(owner: string, provider?: "imessage"): { token: string; expiresAt: number } {
        const admissionTime = this.#now();
        this.#removeExpired(admissionTime);
        if (this.#leases.size >= this.#maxActive || this.#countActiveForOwner(owner) >= this.#maxActivePerOwner) {
            throw new RepairSnapshotError(503, "repair_snapshot_capacity", REPAIR_SNAPSHOT_CAPACITY_MESSAGE);
        }
        const beforePreparation = this.#captureStamp(provider);
        this.#prepareDeletionLedger();
        if (provider) readMessageStateForRepair(() => this.#messageState!.prepare());
        const stamp = this.#captureStamp(provider);
        if (!sameBaseStamp(beforePreparation, stamp)) {
            throw new RepairSnapshotError(409, "repair_snapshot_changed", REPAIR_SNAPSHOT_CHANGED_MESSAGE);
        }
        const token = this.#uniqueToken();
        const expiresAt = this.#now() + this.#ttlMs;
        if (!Number.isSafeInteger(expiresAt)) {
            throw new RangeError("repair snapshot expiry exceeds the safe integer range");
        }
        // There is no await between capturing the source stamp and minting this boundary.
        const checkpoint = provider ? readMessageStateForRepair(() => this.#messageState!.checkpoint(owner)) : undefined;
        if (!sameStamp(stamp, this.#captureStamp(provider))) {
            throw new RepairSnapshotError(409, "repair_snapshot_changed", REPAIR_SNAPSHOT_CHANGED_MESSAGE);
        }
        this.#leases.set(token, { owner, expiresAt, stamp, pageCount: 0, pagesInFlight: 0, provider, checkpoint });
        return { token, expiresAt };
    }

    /** Scope comes from an authenticated, owner-bound lease, never from page input. */
    providerForPage(owner: string, token: string): "imessage" | undefined {
        return this.#validatedPageLease(owner, token).provider;
    }

    /** Validate before a page reads and return the one-shot completion for a valid response. */
    preparePage(owner: string, token: string): () => void {
        const lease = this.#validatedPageLease(owner, token);
        lease.pagesInFlight += 1;
        let completed = false;
        return () => {
            if (completed) return;
            const current = this.#validatedPageLease(owner, token);
            if (current !== lease || current.pagesInFlight <= 0) {
                throw new RepairSnapshotError(409, "repair_snapshot_invalid", REPAIR_SNAPSHOT_INVALID_MESSAGE);
            }
            current.pagesInFlight -= 1;
            current.pageCount += 1;
            completed = true;
        };
    }

    #validatedPageLease(owner: string, token: string): RepairSnapshotLease {
        const now = this.#now();
        this.#removeExpired(now);
        const lease = this.#leases.get(token);
        if (!lease || lease.owner !== owner || lease.expiresAt <= now) {
            throw new RepairSnapshotError(409, "repair_snapshot_invalid", REPAIR_SNAPSHOT_INVALID_MESSAGE);
        }
        let current: RepairSnapshotStamp;
        try {
            current = this.#captureStamp(lease.provider);
        } catch (error) {
            this.#leases.delete(token);
            throw error;
        }
        if (!sameStamp(lease.stamp, current)) {
            this.#leases.delete(token);
            throw new RepairSnapshotError(409, "repair_snapshot_changed", REPAIR_SNAPSHOT_CHANGED_MESSAGE);
        }
        return lease;
    }

    finish(owner: string, token: string): void {
        this.#finish(owner, token);
    }

    finishProvider(owner: string, token: string): Extract<ProviderRepairResultV2, { action: "finish" }> {
        const lease = this.#finish(owner, token, "imessage");
        const identity = lease.stamp.messageState!;
        return {
            version: 2, action: "finish", provider: "imessage", stable: true,
            providerEpoch: identity.providerEpoch, ledgerEpoch: identity.ledgerEpoch,
            checkpoint: lease.checkpoint!, sequence: identity.head
        };
    }

    #finish(owner: string, token: string, provider?: "imessage"): RepairSnapshotLease {
        const now = this.#now();
        this.#removeExpired(now);
        const lease = this.#leases.get(token);
        // Consume before checking. A failed or successful proof is one-shot, so a lost response can
        // never be replayed later against a different server state.
        if (!lease || lease.owner !== owner || lease.expiresAt <= now) {
            throw new RepairSnapshotError(409, "repair_snapshot_invalid", REPAIR_SNAPSHOT_INVALID_MESSAGE);
        }
        this.#leases.delete(token);
        if (lease.provider !== provider) {
            throw new RepairSnapshotError(409, "repair_snapshot_invalid", REPAIR_SNAPSHOT_INVALID_MESSAGE);
        }
        // The documented client is sequential. Still fail closed if a buggy or hostile caller
        // races finish against a page whose validated output has not completed yet.
        if (lease.pagesInFlight > 0) {
            throw new RepairSnapshotError(409, "repair_snapshot_invalid", REPAIR_SNAPSHOT_INVALID_MESSAGE);
        }
        if (lease.pageCount === 0) {
            throw new RepairSnapshotError(409, "repair_snapshot_unbound", REPAIR_SNAPSHOT_UNBOUND_MESSAGE);
        }
        const current = this.#captureStamp(lease.provider);
        if (!sameStamp(lease.stamp, current)) {
            throw new RepairSnapshotError(409, "repair_snapshot_changed", REPAIR_SNAPSHOT_CHANGED_MESSAGE);
        }
        return lease;
    }

    cancel(owner: string, token: string): boolean {
        this.#removeExpired(this.#now());
        const lease = this.#leases.get(token);
        if (!lease || lease.owner !== owner) return false;
        this.#leases.delete(token);
        return true;
    }

    #captureStamp(provider?: "imessage"): RepairSnapshotStamp {
        if (!this.#chatDatabaseAvailable()) {
            throw new RepairSnapshotError(503, "repair_snapshot_unavailable", REPAIR_SNAPSHOT_UNAVAILABLE_MESSAGE);
        }
        // RCS has its own SQLite owner and no change counter that covers every conversation, attachment
        // and cache write, so this stamp cannot prove that RCS state is unchanged.
        if (!provider && this.#readRcsEnabled()) {
            throw new RepairSnapshotError(409, "repair_snapshot_rcs_active", REPAIR_SNAPSHOT_RCS_MESSAGE);
        }
        if (provider && !this.#messageState) {
            throw new RepairSnapshotError(503, "repair_snapshot_unavailable", REPAIR_SNAPSHOT_UNAVAILABLE_MESSAGE);
        }
        const config = this.#readConfigAuthority();
        const chatDataVersion = readRepairSnapshotSource(this.#readChatDataVersion);
        const deletion = this.#readDeletionAuthority();
        if (!Number.isSafeInteger(chatDataVersion) || chatDataVersion < 0) {
            throw new Error("chat database returned an invalid data_version");
        }
        if (
            typeof config.generation !== "string" ||
            config.generation.length === 0 ||
            !Number.isSafeInteger(config.revision) ||
            config.revision < 0
        ) {
            throw new Error("configuration authority is invalid");
        }
        if (
            typeof deletion.epoch !== "string" ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(deletion.epoch) ||
            typeof deletion.head !== "bigint" ||
            deletion.head < 0n ||
            deletion.head > 9_223_372_036_854_775_807n
        ) {
            throw new Error("deletion observation authority is invalid");
        }
        return {
            chatDataVersion,
            configGeneration: config.generation,
            configRevision: config.revision,
            deletionEpoch: deletion.epoch,
            deletionHead: deletion.head,
            messageState: provider ? readMessageStateForRepair(() => this.#messageState!.authority()) : undefined
        };
    }

    #uniqueToken(): string {
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const token = this.#generateToken();
            if (
                /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(token) &&
                !this.#leases.has(token)
            ) {
                return token;
            }
        }
        throw new Error("repair snapshot token generation failed");
    }

    #removeExpired(now: number): void {
        for (const [token, lease] of this.#leases) {
            if (lease.expiresAt <= now) this.#leases.delete(token);
        }
    }

    #countActiveForOwner(owner: string): number {
        let count = 0;
        for (const lease of this.#leases.values()) {
            if (lease.owner === owner) count += 1;
        }
        return count;
    }
}
