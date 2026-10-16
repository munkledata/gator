import { randomBytes } from "node:crypto";

/** Backup "kind": client theme JSON vs client settings JSON. Both are stored opaquely. */
export type BackupKind = "theme" | "settings";

const BACKUP_REVISION_PATTERN = /^[0-9a-f]{32}$/;

/** One bounded complete list stays comfortably below the app's 16 MiB response limit. */
export const BACKUP_SLOT_LIMITS = Object.freeze({
    newNameCharacters: 80,
    dataBytes: 900 * 1024,
    slotsPerKind: 10,
    aggregateDataBytesPerKind: 9_000 * 1024,
    listResponseBytes: 12 * 1024 * 1024
});

const BACKUP_LIST_ENVELOPE_HEADROOM_BYTES = 1024;

/** A cryptographically random, transport-safe 128-bit backup revision. */
export function generateBackupRevision(): string {
    return randomBytes(16).toString("hex");
}

/** Validate revisions read from persistence or supplied by an injectable test generator. */
export function isBackupRevision(value: unknown): value is string {
    return typeof value === "string" && BACKUP_REVISION_PATTERN.test(value);
}

/** Keep a live slot's display timestamp advancing even when writes share a millisecond. */
export function nextBackupUpdatedAt(now: number, previous?: number): number {
    if (!Number.isSafeInteger(now) || now < 0) {
        throw new Error("backup clock returned an invalid timestamp");
    }
    if (previous === undefined) return now;
    if (!Number.isSafeInteger(previous) || previous < 0 || previous === Number.MAX_SAFE_INTEGER) {
        throw new Error("backup persistence contains an invalid update timestamp");
    }
    return Math.max(now, previous + 1);
}

export const BACKUP_REVISION_CONFLICT_MESSAGE = "the backup slot changed; refresh before trying again";

/** A conditional backup mutation did not match the durable slot revision. */
export class BackupRevisionConflictError extends Error {
    readonly status = 409;
    readonly type = "backup_revision_conflict";

    constructor() {
        super(BACKUP_REVISION_CONFLICT_MESSAGE);
        this.name = "BackupRevisionConflictError";
    }
}

export const BACKUP_CAPACITY_EXCEEDED_MESSAGE =
    "backup capacity exceeded; delete a slot or use a shorter name or smaller backup";

/** A write or complete-list read would exceed the server-owned backup bounds. */
export class BackupCapacityExceededError extends Error {
    readonly status = 413;
    readonly type = "backup_capacity_exceeded";

    constructor() {
        super(BACKUP_CAPACITY_EXCEEDED_MESSAGE);
        this.name = "BackupCapacityExceededError";
    }
}

export interface BackupStorageUsage {
    readonly dataBytes: number;
    readonly nameBytes: number;
}

interface BackupUpsertCapacityInput {
    readonly name: string;
    readonly data: string;
    /** Stored byte usage of the row being replaced, or undefined for a new name. */
    readonly existingUsage?: BackupStorageUsage;
    /** Byte usage for at most slotsPerKind + 1 exact-kind persisted rows. */
    readonly storedUsage: readonly BackupStorageUsage[];
}

/** Reject a persisted or projected kind whose complete list cannot be safely materialized. */
export function assertBackupStorageCapacity(rows: readonly BackupStorageUsage[]): void {
    if (rows.length > BACKUP_SLOT_LIMITS.slotsPerKind) throw new BackupCapacityExceededError();

    let aggregateDataBytes = 0;
    let rawRowBytes = 0;
    for (const row of rows) {
        if (
            !Number.isSafeInteger(row.dataBytes) ||
            row.dataBytes < 0 ||
            !Number.isSafeInteger(row.nameBytes) ||
            row.nameBytes < 0 ||
            row.dataBytes > BACKUP_SLOT_LIMITS.dataBytes
        ) {
            throw new BackupCapacityExceededError();
        }
        aggregateDataBytes += row.dataBytes;
        rawRowBytes += row.dataBytes + row.nameBytes;
    }
    if (
        !Number.isSafeInteger(aggregateDataBytes) ||
        aggregateDataBytes > BACKUP_SLOT_LIMITS.aggregateDataBytesPerKind ||
        !Number.isSafeInteger(rawRowBytes) ||
        rawRowBytes > BACKUP_SLOT_LIMITS.listResponseBytes
    ) {
        throw new BackupCapacityExceededError();
    }
}

/** Apply one prospective mutation to a bounded usage snapshot. */
export function assertBackupUpsertCapacity(input: BackupUpsertCapacityInput): void {
    const projectedUsage = [...input.storedUsage];
    // An overwrite cannot repair a count overage because it does not remove a row.
    if (projectedUsage.length > BACKUP_SLOT_LIMITS.slotsPerKind) {
        throw new BackupCapacityExceededError();
    }

    if (input.existingUsage === undefined) {
        if (input.name.length > BACKUP_SLOT_LIMITS.newNameCharacters) {
            throw new BackupCapacityExceededError();
        }
    } else {
        const existingUsage = input.existingUsage;
        const existingIndex = projectedUsage.findIndex(
            row => row.dataBytes === existingUsage.dataBytes && row.nameBytes === existingUsage.nameBytes
        );
        if (existingIndex < 0) throw new Error("backup capacity snapshot omitted the existing row");
        projectedUsage.splice(existingIndex, 1);
    }

    projectedUsage.push({
        dataBytes: Buffer.byteLength(input.data, "utf8"),
        nameBytes: Buffer.byteLength(input.name, "utf8")
    });
    assertBackupStorageCapacity(projectedUsage);
}

/**
 * A named client backup blob the server persists verbatim so a client can sync it across devices.
 * `data` is opaque (the client's serialized theme/settings) — the server never parses it, and it is
 * NOT the server's own config (so it is never sanitized or merged into ConfigStore). Keyed by
 * (kind, name); saving the same name again overwrites it.
 */
export interface Backup {
    kind: BackupKind;
    name: string;
    data: string;
    revision: string;
    createdAt: number;
    updatedAt: number;
}

/**
 * Preserve historical JSON values on the wire while leaving non-JSON strings opaque. A number too
 * large for JSON (such as `1e999`, which JSON.parse turns into Infinity) also stays the stored text:
 * the response check refuses Infinity, and JSON would send it as null.
 */
export function backupDataForWire(data: string): unknown {
    let parsed: unknown;
    try {
        parsed = JSON.parse(data);
    } catch {
        return data;
    }
    return typeof parsed === "number" && !Number.isFinite(parsed) ? data : parsed;
}

/**
 * Bound the complete success envelope after JSON escaping and metadata expansion. The 1 KiB
 * allowance covers the fixed protocol wrapper around this `data` object.
 */
export function assertBackupListResponseCapacity(backups: readonly Backup[]): void {
    let payload: string;
    try {
        payload = JSON.stringify({
            backups: backups.map(({ name, data, revision, createdAt, updatedAt }) => ({
                name,
                data: backupDataForWire(data),
                revision,
                createdAt,
                updatedAt
            })),
            revisionFence: true
        });
    } catch {
        throw new BackupCapacityExceededError();
    }

    const maxPayloadBytes = BACKUP_SLOT_LIMITS.listResponseBytes - BACKUP_LIST_ENVELOPE_HEADROOM_BYTES;
    if (Buffer.byteLength(payload, "utf8") > maxPayloadBytes) {
        throw new BackupCapacityExceededError();
    }
}

/** Result of an upsert — `created` distinguishes a new backup (…-created) from an overwrite (…-updated). */
export interface UpsertResult {
    backup: Backup;
    created: boolean;
}

/** Omit the options for legacy upsert semantics; null is an explicit create-only fence. */
export interface BackupUpsertOptions {
    readonly expectedRevision: string | null;
}

/** Omit the options for legacy delete semantics; a supplied revision must match exactly. */
export interface BackupDeleteOptions {
    readonly expectedRevision: string;
}

export interface BackupStore {
    list(kind: BackupKind): Promise<Backup[]>;
    get(kind: BackupKind, name: string): Promise<Backup | null>;
    /** Insert or overwrite by (kind, name). `created` is true only for a brand-new name. */
    upsert(kind: BackupKind, name: string, data: string, options?: BackupUpsertOptions): Promise<UpsertResult>;
    delete(kind: BackupKind, name: string, options?: BackupDeleteOptions): Promise<boolean>;
}

export class InMemoryBackupStore implements BackupStore {
    readonly #items = new Map<string, Backup>();
    readonly #now: () => number;
    readonly #genRevision: () => string;

    constructor(opts: { now?: () => number; genRevision?: () => string } = {}) {
        this.#now = opts.now ?? (() => Date.now());
        this.#genRevision = opts.genRevision ?? generateBackupRevision;
    }

    #key(kind: BackupKind, name: string): string {
        return `${kind}\u0000${name}`;
    }

    async list(kind: BackupKind): Promise<Backup[]> {
        const backups = [...this.#items.values()].filter(b => b.kind === kind);
        assertBackupListResponseCapacity(backups);
        return backups;
    }

    async get(kind: BackupKind, name: string): Promise<Backup | null> {
        return this.#items.get(this.#key(kind, name)) ?? null;
    }

    async upsert(kind: BackupKind, name: string, data: string, options?: BackupUpsertOptions): Promise<UpsertResult> {
        const key = this.#key(kind, name);
        const existing = this.#items.get(key);
        if (
            options !== undefined &&
            (options.expectedRevision === null
                ? existing !== undefined
                : existing?.revision !== options.expectedRevision)
        ) {
            throw new BackupRevisionConflictError();
        }
        const kindItems = [...this.#items.values()].filter(backup => backup.kind === kind);
        assertBackupUpsertCapacity({
            name,
            data,
            existingUsage:
                existing === undefined
                    ? undefined
                    : {
                          dataBytes: Buffer.byteLength(existing.data, "utf8"),
                          nameBytes: Buffer.byteLength(existing.name, "utf8")
                      },
            storedUsage: kindItems.map(backup => ({
                dataBytes: Buffer.byteLength(backup.data, "utf8"),
                nameBytes: Buffer.byteLength(backup.name, "utf8")
            }))
        });
        const now = this.#now();
        const revision = this.#genRevision();
        if (!isBackupRevision(revision) || revision === existing?.revision) {
            throw new Error("backup revision generator returned an invalid revision");
        }
        const backup: Backup = {
            kind,
            name,
            data,
            createdAt: existing?.createdAt ?? now,
            updatedAt: nextBackupUpdatedAt(now, existing?.updatedAt),
            revision
        };
        assertBackupListResponseCapacity([...kindItems.filter(item => item.name !== name), backup]);
        this.#items.set(key, backup);
        return { backup, created: !existing };
    }

    async delete(kind: BackupKind, name: string, options?: BackupDeleteOptions): Promise<boolean> {
        const key = this.#key(kind, name);
        const existing = this.#items.get(key);
        if (options !== undefined && existing?.revision !== options.expectedRevision) {
            throw new BackupRevisionConflictError();
        }
        return this.#items.delete(key);
    }
}
