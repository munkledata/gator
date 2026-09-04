import { z } from "zod";
import { defineContractOperation, type Operation, type OperationErrorContract } from "../Operation";
import {
    assertBackupListResponseCapacity,
    backupDataForWire,
    BACKUP_CAPACITY_EXCEEDED_MESSAGE,
    BACKUP_REVISION_CONFLICT_MESSAGE,
    BACKUP_SLOT_LIMITS,
    type Backup,
    type BackupKind,
    type BackupStore
} from "../../backups/Backup";

export interface BackupOperationDeps {
    store: BackupStore;
    /**
     * Emit a domain event (socket + webhook fanout). Backs the theme/settings backup webhook
     * events — which the dashboard only offers now that these ops produce them (Batch 3 removed
     * them for having no producer; Batch 8 restores both the producer and the UI option).
     */
    emit: (event: string, data: unknown) => void;
}

const KINDS: BackupKind[] = ["theme", "settings"];

const BackupDataSchema = z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.record(z.string(), z.unknown()),
    z.array(z.unknown())
]);
const BackupRevisionSchema = z.string().regex(/^[0-9a-f]{32}$/);
const BackupWireSchema = z
    .object({
        name: z.string().min(1),
        data: BackupDataSchema,
        revision: BackupRevisionSchema,
        createdAt: z.number().int().nonnegative(),
        updatedAt: z.number().int().nonnegative()
    })
    .strict();
const BackupListResultSchema = z
    .object({
        backups: z.array(BackupWireSchema).max(BACKUP_SLOT_LIMITS.slotsPerKind),
        revisionFence: z.literal(true)
    })
    .strict();
const DeleteBackupResultSchema = z.object({ removed: z.boolean() }).strict();

const UpsertInput = z.object({
    name: z.string().min(1),
    // Opaque client blob. Accept a string OR any JSON value (serialized to a string for storage),
    // so a client can POST { name, data: {...theme...} } or { name, data: "<json>" }.
    data: z.union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown())]),
    expectedRevision: BackupRevisionSchema.nullable().optional()
});
const DeleteInput = z.object({
    name: z.string().min(1),
    expectedRevision: BackupRevisionSchema.optional()
});

const BACKUP_REVISION_CONFLICT_ERROR = {
    status: 409,
    description: "The supplied backup revision does not match the stored slot revision.",
    type: "backup_revision_conflict",
    retryable: false,
    exampleMessage: BACKUP_REVISION_CONFLICT_MESSAGE,
    fallbackMessage: BACKUP_REVISION_CONFLICT_MESSAGE
} as const satisfies OperationErrorContract;

const BACKUP_CAPACITY_EXCEEDED_ERROR = {
    status: 413,
    description: "The backup write or complete list would exceed the server-owned capacity bounds.",
    type: "backup_capacity_exceeded",
    retryable: false,
    exampleMessage: BACKUP_CAPACITY_EXCEEDED_MESSAGE,
    fallbackMessage: BACKUP_CAPACITY_EXCEEDED_MESSAGE
} as const satisfies OperationErrorContract;

/** Normalize the wire `data` (object|array|string) to the opaque string we persist. */
function toDataString(data: z.infer<typeof UpsertInput>["data"]): string {
    return typeof data === "string" ? data : JSON.stringify(data);
}

/** Public shape returned to clients (parses `data` back to JSON when it round-trips as JSON). */
function toWire(b: Backup): z.input<typeof BackupWireSchema> {
    return {
        name: b.name,
        data: BackupDataSchema.parse(backupDataForWire(b.data)),
        revision: b.revision,
        createdAt: b.createdAt,
        updatedAt: b.updatedAt
    };
}

/**
 * CRUD for client theme + settings backups. Each kind gets list/save/delete; a save emits
 * `<kind>-backup-created` or `-updated`, a delete emits `<kind>-backup-deleted`.
 */
export function buildBackupOperations(deps: BackupOperationDeps): Operation[] {
    const ops: Operation[] = [];
    for (const kind of KINDS) {
        ops.push(
            defineContractOperation({
                name: `get-${kind}-backups`,
                method: "GET",
                path: `/api/v1/backup/${kind}`,
                auth: true,
                input: z.object({}).passthrough(),
                outputSchema: BackupListResultSchema,
                errors: [BACKUP_CAPACITY_EXCEEDED_ERROR],
                summary: `List saved ${kind} backups`,
                examples: [
                    {
                        name: `${kind}-backup-list`,
                        input: {},
                        output: {
                            backups: [
                                {
                                    name: "Example",
                                    data: { appearance: "dark" },
                                    revision: "00112233445566778899aabbccddeeff",
                                    createdAt: 1_800_000_000_000,
                                    updatedAt: 1_800_000_000_000
                                }
                            ],
                            revisionFence: true
                        }
                    }
                ],
                handler: async () => {
                    const backups = await deps.store.list(kind);
                    assertBackupListResponseCapacity(backups);
                    return {
                        backups: backups.map(toWire),
                        revisionFence: true as const
                    };
                }
            }),
            defineContractOperation({
                name: `create-${kind}-backup`,
                method: "POST",
                path: `/api/v1/backup/${kind}`,
                auth: true,
                input: UpsertInput,
                outputSchema: BackupWireSchema,
                errors: [BACKUP_REVISION_CONFLICT_ERROR, BACKUP_CAPACITY_EXCEEDED_ERROR],
                summary: `Save (create or overwrite) a ${kind} backup by name`,
                examples: [
                    {
                        name: `save-${kind}-backup`,
                        input: {
                            name: "Example",
                            data: { appearance: "dark" },
                            expectedRevision: null
                        },
                        output: {
                            name: "Example",
                            data: { appearance: "dark" },
                            revision: "00112233445566778899aabbccddeeff",
                            createdAt: 1_800_000_000_000,
                            updatedAt: 1_800_000_000_000
                        }
                    }
                ],
                handler: async (_ctx, input) => {
                    const data = toDataString(input.data);
                    const { backup, created } =
                        input.expectedRevision === undefined
                            ? await deps.store.upsert(kind, input.name, data)
                            : await deps.store.upsert(kind, input.name, data, {
                                  expectedRevision: input.expectedRevision
                              });
                    deps.emit(`${kind}-backup-${created ? "created" : "updated"}`, { name: backup.name });
                    return toWire(backup);
                }
            }),
            defineContractOperation({
                name: `delete-${kind}-backup`,
                method: "DELETE",
                path: `/api/v1/backup/${kind}/:name`,
                auth: true,
                input: DeleteInput,
                outputSchema: DeleteBackupResultSchema,
                errors: [BACKUP_REVISION_CONFLICT_ERROR],
                summary: `Delete a ${kind} backup by name`,
                examples: [
                    {
                        name: `delete-${kind}-backup`,
                        input: {
                            name: "Example",
                            expectedRevision: "00112233445566778899aabbccddeeff"
                        },
                        output: { removed: true }
                    }
                ],
                handler: async (_ctx, input) => {
                    const removed =
                        input.expectedRevision === undefined
                            ? await deps.store.delete(kind, input.name)
                            : await deps.store.delete(kind, input.name, {
                                  expectedRevision: input.expectedRevision
                              });
                    if (removed) deps.emit(`${kind}-backup-deleted`, { name: input.name });
                    return { removed };
                }
            })
        );
    }
    return ops;
}
