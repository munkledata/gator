import { z } from "zod";
import { defineOperation, type Operation } from "../Operation";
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
function toWire(b: Backup): Record<string, unknown> {
    let data: unknown = b.data;
    try {
        data = JSON.parse(b.data);
    } catch {
        /* keep the raw string when it isn't JSON */
    }
    return { name: b.name, data, createdAt: b.createdAt, updatedAt: b.updatedAt };
}

/**
 * CRUD for client theme + settings backups. Each kind gets list/save/delete; a save emits
 * `<kind>-backup-created` or `-updated`, a delete emits `<kind>-backup-deleted`.
 */
export function buildBackupOperations(deps: BackupOperationDeps): Operation[] {
    const ops: Operation[] = [];
    for (const kind of KINDS) {
        ops.push(
            defineOperation({
                name: `get-${kind}-backups`,
                method: "GET",
                path: `/api/v1/backup/${kind}`,
                auth: true,
                input: z.object({}).passthrough(),
                summary: `List saved ${kind} backups`,
                handler: async () => ({ backups: (await deps.store.list(kind)).map(toWire) })
            }),
            defineOperation({
                name: `create-${kind}-backup`,
                method: "POST",
                path: `/api/v1/backup/${kind}`,
                auth: true,
                input: UpsertInput,
                summary: `Save (create or overwrite) a ${kind} backup by name`,
                handler: async (_ctx, input) => {
                    const { backup, created } = await deps.store.upsert(kind, input.name, toDataString(input.data));
                    deps.emit(`${kind}-backup-${created ? "created" : "updated"}`, { name: backup.name });
                    return toWire(backup);
                }
            }),
            defineOperation({
                name: `delete-${kind}-backup`,
                method: "DELETE",
                path: `/api/v1/backup/${kind}/:name`,
                auth: true,
                input: z.object({ name: z.string().min(1) }),
                summary: `Delete a ${kind} backup by name`,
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
