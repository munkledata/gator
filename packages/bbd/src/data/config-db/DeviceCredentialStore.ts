import { createHash, randomBytes, randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { isCanonicalFcmPushUuidV4 } from "@bluebubbles/protocol";
import {
    DEVICE_CREDENTIAL_TOKEN_PREFIX,
    DEVICE_CREDENTIAL_SCOPE_VALUES,
    isDeviceCredentialScope,
    isDeviceCredentialToken,
    type DeviceCredentialScope,
    type DeviceCredentialSummary
} from "@bluebubbles/admin-contract";
import type { ApplicationDatabaseConnection } from "./ApplicationDatabase";

export { DEVICE_CREDENTIAL_TOKEN_PREFIX } from "@bluebubbles/admin-contract";
export const MAX_ACTIVE_DEVICE_CREDENTIALS = 256;
export const MAX_LISTED_DEVICE_CREDENTIALS = 1_024;

const DEVICE_CREDENTIAL_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_GENERATION_ATTEMPTS = 8;
const LAST_USED_WRITE_INTERVAL_MS = 60_000;
const VERIFIER_DOMAIN = "gator:device-credential:v1:";
const SERVER_INSTALLATION_ID_CONFIG_KEY = "server-installation-id-v1";

interface DeviceCredentialRow {
    id: unknown;
    deviceId: unknown;
    name: unknown;
    scopes: unknown;
    createdAt: unknown;
    lastUsedAt: unknown;
    revokedAt: unknown;
}

interface CountRow {
    count: unknown;
}

interface PushAuthorityRow {
    id: unknown;
    deviceId: unknown;
    scopes: unknown;
    revokedAt: unknown;
}

interface ConfigValueRow {
    value: unknown;
}

export interface AuthenticatedDeviceCredential {
    credentialId: string;
    deviceId: string;
    scopes: readonly DeviceCredentialScope[];
}

export type DeviceCredentialAuthorizationResult =
    | { result: "ok"; credential: AuthenticatedDeviceCredential }
    | { result: "unauthorized" }
    | { result: "insufficient_scope" };

export interface IssuedDeviceCredential {
    credential: DeviceCredentialSummary;
    /** Returned once; the store retains only its verifier. */
    token: string;
}

export interface RevokedDeviceCredential {
    credential: DeviceCredentialSummary;
    revoked: boolean;
}

export interface PushDeviceAuthoritySnapshot {
    /** Device IDs that are governed by a scoped credential, including durable revoked tombstones. */
    managedDeviceIds: ReadonlySet<string>;
    /** Managed IDs whose credential is active and carries every requested scope. */
    authorizedDeviceIds: ReadonlySet<string>;
    /** Durable active credential UUID for each authorized device ID. */
    authorizedPrincipalIdsByDeviceId: ReadonlyMap<string, string>;
}

export class DeviceCredentialCapacityError extends Error {
    constructor() {
        super("active device credential limit reached; revoke an existing credential before issuing another");
        this.name = "DeviceCredentialCapacityError";
    }
}

function safeTimestamp(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function currentTimestamp(now: () => number): number {
    const value = now();
    if (!safeTimestamp(value)) throw new Error("device credential clock is invalid");
    return value;
}

function canonicalScopes(scopes: readonly DeviceCredentialScope[]): DeviceCredentialScope[] {
    if (
        scopes.length === 0 ||
        scopes.length > DEVICE_CREDENTIAL_SCOPE_VALUES.length ||
        scopes.some(scope => !isDeviceCredentialScope(scope)) ||
        new Set(scopes).size !== scopes.length
    ) {
        throw new Error("device credential scopes are invalid");
    }
    const requested = new Set<DeviceCredentialScope>(scopes);
    return DEVICE_CREDENTIAL_SCOPE_VALUES.filter(scope => requested.has(scope));
}

function parseScopes(value: unknown): DeviceCredentialScope[] {
    if (typeof value !== "string" || value.length > 512) {
        throw new Error("device credential storage is invalid");
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(value);
    } catch {
        throw new Error("device credential storage is invalid");
    }
    if (!Array.isArray(parsed)) throw new Error("device credential storage is invalid");
    return canonicalScopes(parsed as DeviceCredentialScope[]);
}

function parseSummary(row: DeviceCredentialRow): DeviceCredentialSummary {
    if (
        typeof row.id !== "string" ||
        !DEVICE_CREDENTIAL_UUID_PATTERN.test(row.id) ||
        typeof row.deviceId !== "string" ||
        !DEVICE_CREDENTIAL_UUID_PATTERN.test(row.deviceId) ||
        typeof row.name !== "string" ||
        row.name.length === 0 ||
        row.name.length > 256 ||
        !safeTimestamp(row.createdAt) ||
        (row.lastUsedAt !== null && !safeTimestamp(row.lastUsedAt)) ||
        (row.revokedAt !== null && !safeTimestamp(row.revokedAt))
    ) {
        throw new Error("device credential storage is invalid");
    }
    return {
        id: row.id,
        deviceId: row.deviceId,
        name: row.name,
        scopes: parseScopes(row.scopes),
        createdAt: row.createdAt,
        lastUsedAt: row.lastUsedAt,
        revokedAt: row.revokedAt
    };
}

function verifierFor(token: string): string {
    return createHash("sha256").update(VERIFIER_DOMAIN, "utf8").update(token, "utf8").digest("hex");
}

function isUniqueCollision(error: unknown): boolean {
    return (
        error instanceof Database.SqliteError &&
        (error.code === "SQLITE_CONSTRAINT_PRIMARYKEY" || error.code === "SQLITE_CONSTRAINT_UNIQUE")
    );
}

function rowCount(value: unknown): number {
    if (!value || typeof value !== "object") throw new Error("device credential storage is invalid");
    const count = (value as CountRow).count;
    if (!safeTimestamp(count)) throw new Error("device credential storage is invalid");
    return count;
}

const SUMMARY_PROJECTION =
    "id, device_id AS deviceId, name, scopes, created_at AS createdAt, " +
    "last_used_at AS lastUsedAt, revoked_at AS revokedAt";

/**
 * SQLite authority for random per-device credentials. The usable bearer is never written to disk;
 * authentication hashes the presented token and looks up only the one-way verifier.
 */
export class DeviceCredentialStore {
    readonly #connection: ApplicationDatabaseConnection;
    readonly #now: () => number;

    constructor(connection: ApplicationDatabaseConnection, now: () => number = Date.now) {
        this.#connection = connection;
        this.#now = now;
    }

    list(): DeviceCredentialSummary[] {
        // Bound dashboard output only. Revoked rows remain durable authorization tombstones even
        // after older entries fall outside this view, so a restored stale push row cannot revive.
        const rows = this.#connection.sqlite
            .prepare(
                "SELECT " +
                    SUMMARY_PROJECTION +
                    " FROM device_credentials " +
                    "ORDER BY (revoked_at IS NOT NULL), created_at DESC, id LIMIT ?"
            )
            .all(MAX_LISTED_DEVICE_CREDENTIALS) as DeviceCredentialRow[];
        return rows.map(parseSummary);
    }

    issue(name: string, scopes: readonly DeviceCredentialScope[]): IssuedDeviceCredential {
        const normalizedName = name.trim();
        if (normalizedName.length === 0 || normalizedName.length > 256) {
            throw new Error("device credential name is invalid");
        }
        const normalizedScopes = canonicalScopes(scopes);
        const createdAt = currentTimestamp(this.#now);
        const sqlite = this.#connection.sqlite;

        for (let attempt = 0; attempt < TOKEN_GENERATION_ATTEMPTS; attempt += 1) {
            const id = randomUUID();
            const deviceId = randomUUID();
            const token = DEVICE_CREDENTIAL_TOKEN_PREFIX + randomBytes(32).toString("base64url");
            const verifier = verifierFor(token);
            try {
                const insert = sqlite.transaction(() => {
                    const active = rowCount(
                        sqlite
                            .prepare("SELECT COUNT(*) AS count FROM device_credentials WHERE revoked_at IS NULL")
                            .get()
                    );
                    if (active >= MAX_ACTIVE_DEVICE_CREDENTIALS) throw new DeviceCredentialCapacityError();

                    sqlite
                        .prepare(
                            "INSERT INTO device_credentials " +
                                "(id, device_id, name, verifier, scopes, created_at, last_used_at, revoked_at) " +
                                "VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)"
                        )
                        .run(id, deviceId, normalizedName, verifier, JSON.stringify(normalizedScopes), createdAt);
                });
                insert.immediate();
                return {
                    credential: {
                        id,
                        deviceId,
                        name: normalizedName,
                        scopes: normalizedScopes,
                        createdAt,
                        lastUsedAt: null,
                        revokedAt: null
                    },
                    token
                };
            } catch (error) {
                if (error instanceof DeviceCredentialCapacityError) throw error;
                if (!isUniqueCollision(error)) throw error;
            }
        }
        throw new Error("device credential generation failed");
    }

    authenticate(token: string | undefined): AuthenticatedDeviceCredential | null {
        if (!isDeviceCredentialToken(token)) return null;
        const row = this.#connection.sqlite
            .prepare(
                "SELECT " +
                    SUMMARY_PROJECTION +
                    " FROM device_credentials " +
                    "WHERE verifier = ? AND revoked_at IS NULL LIMIT 1"
            )
            .get(verifierFor(token)) as DeviceCredentialRow | undefined;
        if (!row) return null;
        const summary = parseSummary(row);
        this.#touch(summary);
        return {
            credentialId: summary.id,
            deviceId: summary.deviceId,
            scopes: summary.scopes
        };
    }

    authenticateForSelfRevocation(token: string | undefined): AuthenticatedDeviceCredential | null {
        if (!isDeviceCredentialToken(token)) return null;
        const row = this.#connection.sqlite
            .prepare(
                "SELECT " +
                    SUMMARY_PROJECTION +
                    " FROM device_credentials " +
                    "WHERE verifier = ? AND revoked_at IS NOT NULL LIMIT 1"
            )
            .get(verifierFor(token)) as DeviceCredentialRow | undefined;
        if (!row) return null;
        const summary = parseSummary(row);
        return {
            credentialId: summary.id,
            deviceId: summary.deviceId,
            scopes: summary.scopes
        };
    }

    authorizeForSelfRevocation(
        identity: Pick<AuthenticatedDeviceCredential, "credentialId" | "deviceId">
    ): { result: "ok" | "unauthorized" } {
        const row = this.#connection.sqlite
            .prepare(
                "SELECT " +
                    SUMMARY_PROJECTION +
                    " FROM device_credentials " +
                    "WHERE id = ? AND revoked_at IS NOT NULL LIMIT 1"
            )
            .get(identity.credentialId) as DeviceCredentialRow | undefined;
        if (!row) return { result: "unauthorized" };
        const summary = parseSummary(row);
        return { result: summary.deviceId === identity.deviceId ? "ok" : "unauthorized" };
    }

    authorize(
        identity: Pick<AuthenticatedDeviceCredential, "credentialId" | "deviceId">,
        requiredScopes: readonly DeviceCredentialScope[]
    ): DeviceCredentialAuthorizationResult {
        const row = this.#connection.sqlite
            .prepare(
                "SELECT " +
                    SUMMARY_PROJECTION +
                    " FROM device_credentials " +
                    "WHERE id = ? AND revoked_at IS NULL LIMIT 1"
            )
            .get(identity.credentialId) as DeviceCredentialRow | undefined;
        if (!row) return { result: "unauthorized" };
        const summary = parseSummary(row);
        if (summary.deviceId !== identity.deviceId) return { result: "unauthorized" };
        if (requiredScopes.some(scope => !summary.scopes.includes(scope))) {
            return { result: "insufficient_scope" };
        }
        this.#touch(summary);
        return {
            result: "ok",
            credential: {
                credentialId: summary.id,
                deviceId: summary.deviceId,
                scopes: summary.scopes
            }
        };
    }

    revoke(id: string): RevokedDeviceCredential | null {
        if (!DEVICE_CREDENTIAL_UUID_PATTERN.test(id)) return null;
        const revokedAt = currentTimestamp(this.#now);
        const sqlite = this.#connection.sqlite;
        const revoke = sqlite.transaction((): RevokedDeviceCredential | null => {
            const row = sqlite
                .prepare("SELECT " + SUMMARY_PROJECTION + " FROM device_credentials WHERE id = ? LIMIT 1")
                .get(id) as DeviceCredentialRow | undefined;
            if (!row) return null;
            const existing = parseSummary(row);
            if (existing.revokedAt !== null) return { credential: existing, revoked: false };
            const result = sqlite
                .prepare("UPDATE device_credentials SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
                .run(revokedAt, id);
            if (result.changes !== 1) throw new Error("device credential revocation failed");
            return { credential: { ...existing, revokedAt }, revoked: true };
        });
        return revoke.immediate();
    }

    /** One bulk query per fanout; unmanaged legacy push rows retain shared-password compatibility. */
    pushDeviceAuthority(requiredScopes: readonly DeviceCredentialScope[]): PushDeviceAuthoritySnapshot {
        const normalizedScopes = canonicalScopes(requiredScopes);
        const rows = this.#connection.sqlite
            .prepare("SELECT id, device_id AS deviceId, scopes, revoked_at AS revokedAt " + "FROM device_credentials")
            .all() as PushAuthorityRow[];
        const managedDeviceIds = new Set<string>();
        const authorizedDeviceIds = new Set<string>();
        const authorizedPrincipalIdsByDeviceId = new Map<string, string>();
        for (const row of rows) {
            if (
                typeof row.id !== "string" ||
                !isCanonicalFcmPushUuidV4(row.id) ||
                typeof row.deviceId !== "string" ||
                !isCanonicalFcmPushUuidV4(row.deviceId) ||
                (row.revokedAt !== null && !safeTimestamp(row.revokedAt))
            ) {
                throw new Error("device credential storage is invalid");
            }
            const scopes = parseScopes(row.scopes);
            managedDeviceIds.add(row.deviceId);
            if (row.revokedAt === null && normalizedScopes.every(scope => scopes.includes(scope))) {
                authorizedDeviceIds.add(row.deviceId);
                authorizedPrincipalIdsByDeviceId.set(row.deviceId, row.id);
            }
        }
        return { managedDeviceIds, authorizedDeviceIds, authorizedPrincipalIdsByDeviceId };
    }

    /**
     * Stable, nonsecret installation identity used only inside authenticated V3 push AAD and its
     * registration acknowledgement. The generic config table already provides an atomic durable
     * key/value namespace, so this does not require a schema migration or share the config blob.
     */
    serverInstallationId(): string {
        const sqlite = this.#connection.sqlite;
        const readOrCreate = sqlite.transaction((): string => {
            const existing = sqlite
                .prepare("SELECT value FROM config WHERE key = ? LIMIT 1")
                .get(SERVER_INSTALLATION_ID_CONFIG_KEY) as ConfigValueRow | undefined;
            if (existing !== undefined) {
                if (typeof existing.value !== "string" || !isCanonicalFcmPushUuidV4(existing.value)) {
                    throw new Error("server installation identity storage is invalid");
                }
                return existing.value;
            }

            const id = randomUUID();
            if (!isCanonicalFcmPushUuidV4(id)) {
                throw new Error("server installation identity generation failed");
            }
            sqlite.prepare("INSERT INTO config (key, value) VALUES (?, ?)").run(SERVER_INSTALLATION_ID_CONFIG_KEY, id);
            return id;
        });
        return readOrCreate.immediate();
    }

    #touch(summary: DeviceCredentialSummary): void {
        const now = currentTimestamp(this.#now);
        if (summary.lastUsedAt !== null && now - summary.lastUsedAt < LAST_USED_WRITE_INTERVAL_MS) return;
        this.#connection.sqlite
            .prepare(
                "UPDATE device_credentials SET last_used_at = ? WHERE id = ? AND revoked_at IS NULL " +
                    "AND (last_used_at IS NULL OR last_used_at <= ?)"
            )
            .run(now, summary.id, now - LAST_USED_WRITE_INTERVAL_MS);
    }
}
