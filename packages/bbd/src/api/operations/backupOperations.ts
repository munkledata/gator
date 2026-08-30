import { z } from "zod";
import { defineContractOperation, type Operation } from "../Operation";
import type { Backup, BackupKind, BackupStore } from "../../backups/Backup";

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
const BackupWireSchema = z.object({
    name: z.string().min(1),
    data: BackupDataSchema,
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative()
}).strict();
const BackupListResultSchema = z.object({ backups: z.array(BackupWireSchema) }).strict();
const DeleteBackupResultSchema = z.object({ removed: z.boolean() }).strict();

const UpsertInput = z.object({
    name: z.string().min(1),
    // Opaque client blob. Accept a string OR any JSON value (serialized to a string for storage),
    // so a client can POST { name, data: {...theme...} } or { name, data: "<json>" }.
    data: z.union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown())])
});

/** Normalize the wire `data` (object|array|string) to the opaque string we persist. */
function toDataString(data: z.infer<typeof UpsertInput>["data"]): string {
    return typeof data === "string" ? data : JSON.stringify(data);
}

/** Public shape returned to clients (parses `data` back to JSON when it round-trips as JSON). */
function toWire(b: Backup): z.input<typeof BackupWireSchema> {
    let data: unknown = b.data;
    try {
        data = JSON.parse(b.data);
    } catch {
        /* keep the raw string when it isn't JSON */
    }
    return {
        name: b.name,
        data: BackupDataSchema.parse(data),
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
                                    createdAt: 1_800_000_000_000,
                                    updatedAt: 1_800_000_000_000
                                }
                            ]
                        }
                    }
                ],
                handler: async () => ({ backups: (await deps.store.list(kind)).map(toWire) })
            }),
            defineContractOperation({
                name: `create-${kind}-backup`,
                method: "POST",
                path: `/api/v1/backup/${kind}`,
                auth: true,
                input: UpsertInput,
                outputSchema: BackupWireSchema,
                summary: `Save (create or overwrite) a ${kind} backup by name`,
                examples: [
                    {
                        name: `save-${kind}-backup`,
                        input: { name: "Example", data: { appearance: "dark" } },
                        output: {
                            name: "Example",
                            data: { appearance: "dark" },
                            createdAt: 1_800_000_000_000,
                            updatedAt: 1_800_000_000_000
                        }
                    }
                ],
                handler: async (_ctx, input) => {
                    const { backup, created } = await deps.store.upsert(kind, input.name, toDataString(input.data));
                    deps.emit(`${kind}-backup-${created ? "created" : "updated"}`, { name: backup.name });
                    return toWire(backup);
                }
            }),
            defineContractOperation({
                name: `delete-${kind}-backup`,
                method: "DELETE",
                path: `/api/v1/backup/${kind}/:name`,
                auth: true,
                input: z.object({ name: z.string().min(1) }),
                outputSchema: DeleteBackupResultSchema,
                summary: `Delete a ${kind} backup by name`,
                examples: [
                    {
                        name: `delete-${kind}-backup`,
                        input: { name: "Example" },
                        output: { removed: true }
                    }
                ],
                handler: async (_ctx, input) => {
                    const removed = await deps.store.delete(kind, input.name);
                    if (removed) deps.emit(`${kind}-backup-deleted`, { name: input.name });
                    return { removed };
                }
            })
        );
    }
    return ops;
}
