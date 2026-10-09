import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { eq, getTableColumns, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { webhooksTable } from "../data/config-db/tables";
import { applyWebhookPatch, type CreateWebhook, type UpdateWebhook, type Webhook, type WebhookStore } from "./Webhook";
import type { ApplicationDatabaseConnection } from "../data/config-db/ApplicationDatabase";
import type { SecretEnvelopeVault } from "../data/config-db/secretEnvelope";
import { secretsEqual } from "../data/config-db/secretEnvelope";
import { SecretStorageUnavailableError } from "../data/config-db/VaultedConfigStore";
import {
    BOUNDED_WEBHOOK_SECRET_PROJECTION_SQL,
    WEBHOOK_SECRET_ENVELOPE_MAX_STORAGE_BYTES,
    WEBHOOK_SECRET_MAX_STORAGE_BYTES
} from "./webhookSecretPersistence";
import {
    CreateWebhookInputSchema,
    LegacyWebhookUrlSchema,
    WebhookEventsSchema,
    WebhookIdSchema,
    WebhookSecretSchema,
    WebhookUnixMillisecondsSchema,
    UpdateWebhookInputSchema
} from "@bluebubbles/admin-contract";

const WEBHOOK_EVENTS_JSON_MAX_CODE_UNITS = 65_536;
const WEBHOOK_EVENTS_JSON_MAX_STORAGE_BYTES = WEBHOOK_EVENTS_JSON_MAX_CODE_UNITS * 4;
const INVALID_WEBHOOK_CREATE_INPUT_MESSAGE = "Webhook create input is invalid";
const INVALID_WEBHOOK_UPDATE_INPUT_MESSAGE = "Webhook update input is invalid";
const INVALID_WEBHOOK_DELETE_INPUT_MESSAGE = "Webhook delete input is invalid";
const WEBHOOK_SECRET_PURGE_MARKER_KEY = "__bbd_webhook_plaintext_purge_pending_v1__";
const WEBHOOK_SECRET_PURGE_MARKER_VALUE = "1";
const WEBHOOK_SECRET_STORAGE_UNAVAILABLE_MESSAGE =
    "Secure webhook credential storage is unavailable. Unlock the macOS login Keychain, then quit and reopen Gator.";
const WEBHOOK_SECRET_READ_FAILURE_MESSAGE =
    "A stored webhook signing credential could not be read safely. Restore Keychain access or a trusted configuration backup before restarting.";
const WEBHOOK_SECRET_MIGRATION_FAILURE_MESSAGE =
    "Stored webhook signing credentials could not be migrated safely. Existing stored data was preserved.";

interface PersistedWebhookSecretRow {
    rowid: bigint;
    secret: unknown;
    secretEnvelope: unknown;
}

function requireSecretEnvelopeVault(vault: SecretEnvelopeVault | undefined): SecretEnvelopeVault {
    if (!vault) throw new SecretStorageUnavailableError(WEBHOOK_SECRET_STORAGE_UNAVAILABLE_MESSAGE);
    return vault;
}

function openWebhookSecret(envelope: unknown, vault: SecretEnvelopeVault | undefined): string {
    if (typeof envelope !== "string" || envelope.length === 0) {
        throw new SecretStorageUnavailableError(WEBHOOK_SECRET_READ_FAILURE_MESSAGE);
    }
    let plaintext: string;
    try {
        plaintext = requireSecretEnvelopeVault(vault).open(envelope);
    } catch (error) {
        if (error instanceof SecretStorageUnavailableError) throw error;
        throw new SecretStorageUnavailableError(WEBHOOK_SECRET_READ_FAILURE_MESSAGE, error);
    }
    const admitted = WebhookSecretSchema.safeParse(plaintext);
    if (!admitted.success) throw new SecretStorageUnavailableError(WEBHOOK_SECRET_READ_FAILURE_MESSAGE);
    return admitted.data;
}

function admitWebhookSecret(secret: unknown): string {
    const admitted = WebhookSecretSchema.safeParse(secret);
    if (!admitted.success) {
        throw new SecretStorageUnavailableError(WEBHOOK_SECRET_MIGRATION_FAILURE_MESSAGE);
    }
    return admitted.data;
}

function sealWebhookSecret(secret: unknown, vault: SecretEnvelopeVault | undefined): string {
    const plaintext = admitWebhookSecret(secret);
    const requiredVault = requireSecretEnvelopeVault(vault);
    let envelope: string;
    try {
        envelope = requiredVault.seal(plaintext);
        const roundTrip = requiredVault.open(envelope);
        if (!secretsEqual(roundTrip, plaintext)) throw new Error("envelope round-trip mismatch");
    } catch (error) {
        if (error instanceof SecretStorageUnavailableError) throw error;
        throw new SecretStorageUnavailableError(WEBHOOK_SECRET_STORAGE_UNAVAILABLE_MESSAGE, error);
    }
    return envelope;
}

const WEBHOOK_READ_PROJECTION = {
    ...getTableColumns(webhooksTable),
    events: sql<string>`
        CASE
            WHEN typeof(${webhooksTable.events}) = 'text' THEN
                CASE
                    WHEN length(CAST(${webhooksTable.events} AS BLOB))
                        <= ${WEBHOOK_EVENTS_JSON_MAX_STORAGE_BYTES}
                        THEN ${webhooksTable.events}
                    ELSE ''
                END
            ELSE ''
        END
    `.as("events_admitted")
};

function webhookUpdateCandidate(id: unknown, patch: unknown): Record<string, unknown> {
    if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
        throw new TypeError(INVALID_WEBHOOK_UPDATE_INPUT_MESSAGE);
    }
    const prototype = Object.getPrototypeOf(patch);
    if (prototype !== Object.prototype && prototype !== null) {
        throw new TypeError(INVALID_WEBHOOK_UPDATE_INPUT_MESSAGE);
    }

    const candidate = Object.create(null) as Record<string, unknown>;
    candidate.id = id;
    for (const key of Reflect.ownKeys(patch)) {
        if (key !== "url" && key !== "events" && key !== "secret") {
            throw new TypeError(INVALID_WEBHOOK_UPDATE_INPUT_MESSAGE);
        }
        const descriptor = Object.getOwnPropertyDescriptor(patch, key);
        if (!descriptor || !Object.hasOwn(descriptor, "value")) {
            throw new TypeError(INVALID_WEBHOOK_UPDATE_INPUT_MESSAGE);
        }
        // The shared direct-store interface historically accepts an empty string as the
        // compatibility spelling for clearing a secret; the public schema canonicalizes on null.
        candidate[key] = key === "secret" && descriptor.value === "" ? null : descriptor.value;
    }
    return candidate;
}

/** Production webhook store (better-sqlite3 via Drizzle). */
export class DrizzleWebhookStore implements WebhookStore {
    readonly #db: BetterSQLite3Database;
    readonly #database: ApplicationDatabaseConnection;
    readonly #vault: SecretEnvelopeVault | undefined;
    #startupMaintenanceFailed = false;

    constructor(database: ApplicationDatabaseConnection, vault?: SecretEnvelopeVault) {
        this.#database = database;
        this.#db = database.drizzle;
        this.#vault = vault;
        try {
            this.#retryPendingPlaintextPurge(database);
            this.#migrateLegacySecrets(database);
        } catch {
            // Both steps change nothing when they fail: the purge marker stays, the migration
            // transaction rolls back, and the envelope check writes nothing. So a locked Keychain,
            // a busy config.db or one bad legacy secret must not stop Gator. While the vault is
            // degraded, list() still fails closed, so no webhook is sent unsigned. The next start
            // runs these steps again.
            this.#startupMaintenanceFailed = true;
        }
    }

    /**
     * True when the startup purge or legacy-secret migration could not finish. Stored rows were
     * left unchanged.
     */
    get startupMaintenanceFailed(): boolean {
        return this.#startupMaintenanceFailed;
    }

    /** Retry a crash-durable physical purge before any Keychain-dependent migration work. */
    #retryPendingPlaintextPurge(database: ApplicationDatabaseConnection): void {
        let pending: unknown;
        try {
            pending = database.sqlite
                .prepare("SELECT 1 FROM config WHERE key = ? LIMIT 1")
                .get(WEBHOOK_SECRET_PURGE_MARKER_KEY);
        } catch (error) {
            throw new SecretStorageUnavailableError(WEBHOOK_SECRET_MIGRATION_FAILURE_MESSAGE, error);
        }
        if (pending === undefined) return;

        try {
            database.compact();
            const removed = database.sqlite
                .prepare("DELETE FROM config WHERE key = ?")
                .run(WEBHOOK_SECRET_PURGE_MARKER_KEY);
            if (removed.changes !== 1) throw new Error("webhook plaintext purge marker was not cleared");
        } catch (error) {
            // The marker remains durable unless its exact delete committed, so the next startup
            // retries compaction without requiring the Keychain or touching an envelope.
            throw new SecretStorageUnavailableError(WEBHOOK_SECRET_MIGRATION_FAILURE_MESSAGE, error);
        }
    }

    /**
     * Convert every valid legacy plaintext signing secret to an authenticated envelope. The
     * envelope, plaintext redaction, and durable purge marker commit together; any failure rolls
     * back all three and leaves the old recoverable row untouched.
     */
    #migrateLegacySecrets(database: ApplicationDatabaseConnection): void {
        let rows: PersistedWebhookSecretRow[];
        try {
            rows = database.sqlite
                .prepare(
                    "SELECT rowid, " +
                        BOUNDED_WEBHOOK_SECRET_PROJECTION_SQL +
                        " " +
                        "FROM webhooks ORDER BY rowid"
                )
                .safeIntegers()
                .all(
                    WEBHOOK_SECRET_MAX_STORAGE_BYTES,
                    WEBHOOK_SECRET_ENVELOPE_MAX_STORAGE_BYTES
                ) as PersistedWebhookSecretRow[];
        } catch (error) {
            throw new SecretStorageUnavailableError(WEBHOOK_SECRET_MIGRATION_FAILURE_MESSAGE, error);
        }

        const migrations: Array<{
            rowid: bigint;
            plaintext: string;
            envelope: string;
        }> = [];
        const emptyPlaintextRows: bigint[] = [];
        for (const row of rows) {
            if (row.secret !== null && row.secret !== "") {
                // Plaintext was the pre-v7 runtime authority. Preserve that exact admitted value
                // even if an interrupted/manual state also contains a different envelope.
                const plaintext = admitWebhookSecret(row.secret);
                migrations.push({
                    rowid: row.rowid,
                    plaintext,
                    envelope: sealWebhookSecret(plaintext, this.#vault)
                });
                continue;
            }

            if (row.secretEnvelope !== null) {
                // Authentication and schema validation happen before any row is changed. A stale
                // or wrong Keychain key therefore stops this migration without clearing
                // recoverable data, and the constructor reports it as unfinished maintenance.
                openWebhookSecret(row.secretEnvelope, this.#vault);
            }
            if (row.secret === "") emptyPlaintextRows.push(row.rowid);
        }

        if (migrations.length === 0 && emptyPlaintextRows.length === 0) return;
        try {
            const migrate = database.sqlite.transaction(() => {
                const writeEnvelope = database.sqlite.prepare(
                    "UPDATE webhooks SET secret_envelope = ?, secret = NULL " +
                        "WHERE rowid = ? AND secret = ?"
                );
                const clearEmpty = database.sqlite.prepare(
                    "UPDATE webhooks SET secret = NULL WHERE rowid = ? AND secret = ''"
                );
                for (const migration of migrations) {
                    // Plaintext is the legacy runtime authority. Comparing it prevents a second or
                    // older daemon from rotating/clearing the secret after our read, while still
                    // allowing a valid plaintext row to repair an oversized or malformed envelope.
                    if (
                        writeEnvelope.run(migration.envelope, migration.rowid, migration.plaintext)
                            .changes !== 1
                    ) {
                        throw new Error("webhook secret row changed during migration");
                    }
                }
                for (const rowid of emptyPlaintextRows) {
                    if (clearEmpty.run(rowid).changes !== 1) {
                        throw new Error("empty webhook secret row changed during migration");
                    }
                }
                if (migrations.length > 0) {
                    database.sqlite
                        .prepare(
                            "INSERT INTO config (key, value) VALUES (?, ?) " +
                                "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
                        )
                        .run(WEBHOOK_SECRET_PURGE_MARKER_KEY, WEBHOOK_SECRET_PURGE_MARKER_VALUE);
                }
            });
            migrate.immediate();
        } catch (error) {
            throw new SecretStorageUnavailableError(WEBHOOK_SECRET_MIGRATION_FAILURE_MESSAGE, error);
        }

        if (migrations.length > 0) this.#retryPendingPlaintextPurge(database);
    }

    async create(input: CreateWebhook): Promise<Webhook> {
        let admitted: ReturnType<typeof CreateWebhookInputSchema.safeParse>;
        try {
            admitted = CreateWebhookInputSchema.safeParse(input);
        } catch {
            throw new TypeError(INVALID_WEBHOOK_CREATE_INPUT_MESSAGE);
        }
        if (!admitted.success) throw new TypeError(INVALID_WEBHOOK_CREATE_INPUT_MESSAGE);

        // Work only from the schema-detached values. An omitted or empty event list retains
        // the store's established wildcard meaning.
        const events = admitted.data.events && admitted.data.events.length > 0
            ? [...admitted.data.events]
            : ["*"];
        const webhook: Webhook = {
            id: randomUUID(),
            url: admitted.data.url,
            events,
            createdAt: Date.now(),
            lastUsedAt: null,
            ...(admitted.data.secret !== undefined ? { secret: admitted.data.secret } : {})
        };
        const secretEnvelope = webhook.secret === undefined
            ? null
            : sealWebhookSecret(webhook.secret, this.#vault);
        this.#db
            .insert(webhooksTable)
            .values({
                id: webhook.id,
                url: webhook.url,
                events: JSON.stringify(webhook.events),
                secret: null,
                createdAt: webhook.createdAt,
                secretEnvelope,
                lastUsedAt: null
            })
            .run();
        return webhook;
    }

    async update(id: string, patch: UpdateWebhook): Promise<Webhook | null> {
        let admitted: ReturnType<typeof UpdateWebhookInputSchema.safeParse>;
        try {
            admitted = UpdateWebhookInputSchema.safeParse(webhookUpdateCandidate(id, patch));
        } catch {
            throw new TypeError(INVALID_WEBHOOK_UPDATE_INPUT_MESSAGE);
        }
        if (!admitted.success) throw new TypeError(INVALID_WEBHOOK_UPDATE_INPUT_MESSAGE);

        const admittedPatch: UpdateWebhook = {};
        if (admitted.data.url !== undefined) admittedPatch.url = admitted.data.url;
        if (admitted.data.events !== undefined) admittedPatch.events = [...admitted.data.events];
        if (admitted.data.secret !== undefined) admittedPatch.secret = admitted.data.secret;

        const row = this.#db
            .select(WEBHOOK_READ_PROJECTION)
            .from(webhooksTable)
            .where(eq(webhooksTable.id, admitted.data.id))
            .get();
        if (!row) return null;
        const existing = rowToWebhook(row, this.#vault);
        if (!existing) return null;
        const updated = applyWebhookPatch(existing, admittedPatch);
        const secretEnvelope = admittedPatch.secret === undefined
            ? row.secretEnvelope
            : updated.secret === undefined
              ? null
              : sealWebhookSecret(updated.secret, this.#vault);
        // An edit that leaves the secret alone keeps a legacy plain-text secret that startup could
        // not migrate yet (for example while the Keychain was locked). Clearing it here would
        // silently turn signing off; the next successful start still migrates it.
        const secret = admittedPatch.secret === undefined && row.secretEnvelope === null ? row.secret : null;
        this.#db
            .update(webhooksTable)
            .set({
                url: updated.url,
                events: JSON.stringify(updated.events),
                secret,
                secretEnvelope
            })
            .where(eq(webhooksTable.id, admitted.data.id))
            .run();
        return updated;
    }

    async list(): Promise<Webhook[]> {
        return this.#db
            .select(WEBHOOK_READ_PROJECTION)
            .from(webhooksTable)
            .all()
            .map(row => rowToWebhook(row, this.#vault))
            .filter((webhook): webhook is Webhook => webhook !== undefined);
    }

    async delete(id: string): Promise<boolean> {
        let admitted: ReturnType<typeof WebhookIdSchema.safeParse>;
        try {
            admitted = WebhookIdSchema.safeParse(id);
        } catch {
            throw new TypeError(INVALID_WEBHOOK_DELETE_INPUT_MESSAGE);
        }
        if (!admitted.success) throw new TypeError(INVALID_WEBHOOK_DELETE_INPUT_MESSAGE);
        return this.#db.delete(webhooksTable).where(eq(webhooksTable.id, admitted.data)).run().changes > 0;
    }

    async markUsed(id: string, usedAt: number): Promise<void> {
        const admittedId = WebhookIdSchema.safeParse(id);
        const admittedTime = WebhookUnixMillisecondsSchema.safeParse(usedAt);
        if (!admittedId.success || !admittedTime.success) return;
        this.#database.sqlite
            .prepare(
                "UPDATE webhooks SET last_used_at = ? WHERE id = ? " +
                "AND (last_used_at IS NULL OR last_used_at <= ?)"
            )
            .run(admittedTime.data, admittedId.data, admittedTime.data - 60_000);
    }
}

function rowToWebhook(
    row: typeof webhooksTable.$inferSelect,
    vault?: SecretEnvelopeVault
): Webhook | undefined {
    const id = WebhookIdSchema.safeParse(row.id);
    const url = LegacyWebhookUrlSchema.safeParse(row.url);
    const createdAt = WebhookUnixMillisecondsSchema.safeParse(row.createdAt);
    const lastUsedAt = row.lastUsedAt === null
        ? { success: true as const, data: null }
        : WebhookUnixMillisecondsSchema.safeParse(row.lastUsedAt);
    if (!id.success || !url.success || !createdAt.success || !lastUsedAt.success) return undefined;

    let secret: string | undefined;
    if (row.secretEnvelope !== null) {
        secret = openWebhookSecret(row.secretEnvelope, vault);
    } else if (row.secret !== null && row.secret !== "") {
        const validatedSecret = WebhookSecretSchema.safeParse(row.secret);
        if (!validatedSecret.success) return undefined;
        secret = validatedSecret.data;
    }

    let events: string[] = [];
    try {
        if (
            typeof row.events === "string" &&
            row.events.length <= WEBHOOK_EVENTS_JSON_MAX_CODE_UNITS
        ) {
            const parsed: unknown = JSON.parse(row.events);
            const validated = WebhookEventsSchema.safeParse(parsed);
            if (validated.success) events = [...validated.data];
        }
    } catch {
        // Keep the row visible for repair, but malformed persistence grants no delivery authority.
    }
    return {
        id: id.data,
        url: url.data,
        events,
        createdAt: createdAt.data,
        lastUsedAt: lastUsedAt.data,
        ...(secret !== undefined ? { secret } : {})
    };
}
