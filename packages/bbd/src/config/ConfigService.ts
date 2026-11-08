import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
    CONFIG_PORT_MAX,
    hasOnlyAcceptedConfigPatchKeys,
    isDeviceCredentialToken,
    SERVER_PASSWORD_MINIMUM_MESSAGE,
    SERVER_PASSWORD_RESERVED_DEVICE_CREDENTIAL_MESSAGE,
    serverPasswordMeetsMinimum,
    SOCKET_PORT_MIN,
    type ConfigAuthority
} from "@bluebubbles/admin-contract";
import {
    assertNoRetiredConfigFields,
    type Config,
    ProxyServiceSchema
} from "./configSchema";
import { isSecureServerAddress } from "./serverAddress";
import { normalizeCredentialFreeSmbUrl } from "./sanitize";
import type { ConfigStore } from "../data/config-db/ConfigStore";
import type { EventBus } from "../core/bus";
import type { Logger } from "../core/logger";

const SMB_URL_PATCH_KEY = "messageBackupSmbUrl" as const;
const PROXY_SERVICE_PATCH_KEY = "proxyService" as const;
const SERVER_ADDRESS_PATCH_KEY = "serverAddress" as const;
const SERVER_PASSWORD_PATCH_KEY = "password" as const;
const SOCKET_PORT_PATCH_KEY = "socketPort" as const;
const CredentialFreeSmbUrlSchema = z.unknown().refine(
    value => normalizeCredentialFreeSmbUrl(value) !== null,
    "configured SMB share address is invalid"
);
const ProxyServicePatchValueSchema = ProxyServiceSchema.optional();
const SecureServerAddressSchema = z.unknown().refine(
    isSecureServerAddress,
    "configured server address is invalid"
);
const ServerPasswordPatchValueSchema = z.unknown().refine(
    serverPasswordMeetsMinimum,
    SERVER_PASSWORD_MINIMUM_MESSAGE
).refine(
    value => !isDeviceCredentialToken(value),
    SERVER_PASSWORD_RESERVED_DEVICE_CREDENTIAL_MESSAGE
);
// undefined, the deletion marker of an internal patch, still resets the port to its default.
const SocketPortPatchValueSchema = z.number().int().min(SOCKET_PORT_MIN).max(CONFIG_PORT_MAX).optional();
const UNSUPPORTED_CONFIG_PATCH_MESSAGE = "Unsupported fields cannot be updated through configuration";
const CONFIG_REVISION_EXHAUSTED_MESSAGE = "Configuration revision space is exhausted";

function unsupportedConfigPatchError(): z.ZodError {
    // ZodRealError is Zod 4's ZodError that is also a real Error, like the ones `.parse()` throws.
    return new z.ZodRealError([{
        code: z.ZodIssueCode.custom,
        path: [],
        message: UNSUPPORTED_CONFIG_PATCH_MESSAGE
    }]);
}

export interface ConfigChange {
    key: string;
}

/** The bus channel ConfigService publishes on. */
export interface ConfigEvents {
    "config-changed": ConfigChange[];
}

export interface ConfigServiceSnapshot {
    readonly authority: Readonly<ConfigAuthority>;
    /** Detached from both the persistence store and ConfigService's retained committed value. */
    readonly config: Config;
}

export type ConfigPostCommit = (
    committed: Config,
    authority: Readonly<ConfigAuthority>
) => void;

/**
 * The reconcile loop.
 *
 * Applies a config patch through the store, diffs old vs new, and broadcasts the
 * changed keys on the event bus. Subscribers (the tunnel, notification registry, and retained
 * compatibility observers) react only to the keys they care about — replacing the
 * legacy monolithic `handleConfigUpdate` chain that knew about every consumer.
 */
export class ConfigService {
    readonly #store: ConfigStore;
    readonly #bus: EventBus<ConfigEvents>;
    readonly #logger: Logger;
    readonly #generation: string;
    #revision = 0;
    #committedConfig: Config;
    #writeChain: Promise<void> = Promise.resolve();

    constructor(
        store: ConfigStore,
        bus: EventBus<ConfigEvents>,
        logger: Logger,
        generateAuthority: () => string = randomUUID
    ) {
        this.#store = store;
        this.#bus = bus;
        this.#logger = logger.child({ component: "ConfigService" });
        this.#generation = generateAuthority();
        this.#committedConfig = structuredClone(store.getConfig());
    }

    get(): Config {
        return this.#store.getConfig();
    }

    /** Read one internally consistent, boot-scoped authority and committed config snapshot. */
    snapshot(): ConfigServiceSnapshot {
        return Object.freeze({
            authority: this.#authoritySnapshot(),
            config: structuredClone(this.#committedConfig)
        });
    }

    async update(
        patch: Partial<Config>,
        postCommit?: ConfigPostCommit
    ): Promise<Config> {
        // A fixed patch can be checked immediately. Keep invalid input out of the queue so it
        // neither waits behind an unrelated write nor delays a later valid mutation.
        this.#validatePatchKeys(patch);
        const ownedPatch = structuredClone(patch);
        this.#validatePatch(ownedPatch);
        return this.#enqueue(() => this.#apply(ownedPatch, postCommit));
    }

    /**
     * Build a patch from the latest committed configuration inside the shared write turn.
     * The builder is deliberately synchronous: it cannot hold the persistence queue across
     * unrelated I/O, and its detached snapshot cannot mutate the store by reference.
     */
    async updateFromCurrent(
        builder: (current: Config) => Partial<Config>,
        postCommit?: ConfigPostCommit
    ): Promise<Config> {
        return this.#enqueue(() => {
            const builtPatch = builder(structuredClone(this.#store.getConfig()));
            this.#validatePatchKeys(builtPatch);
            const patch = structuredClone(builtPatch);
            this.#validatePatch(patch);
            return this.#apply(patch, postCommit);
        });
    }

    #enqueue<T>(write: () => Promise<T>): Promise<T> {
        const task = this.#writeChain.then(write, write);
        // A failed validation, builder, or persistence attempt belongs only to its caller. The
        // neutral tail keeps every later accepted write moving in FIFO order.
        this.#writeChain = task.then(
            () => undefined,
            () => undefined
        );
        return task;
    }

    #validatePatchKeys(patch: unknown): void {
        // Inspect the caller-owned object before structuredClone: that clone omits symbols and
        // non-enumerable properties, and those hostile own keys must be rejected rather than erased.
        if (!hasOnlyAcceptedConfigPatchKeys(patch)) throw unsupportedConfigPatchError();
    }

    #validatePatch(patch: Partial<Config>): void {
        const patchRecord = patch as Record<string, unknown>;
        // Retired fields are read-only or removed. Reject even explicit undefined leaves so the
        // reviewed compatibility/tombstone boundary cannot make them writable again.
        assertNoRetiredConfigFields(patchRecord);
        if (Object.prototype.hasOwnProperty.call(patchRecord, SERVER_PASSWORD_PATCH_KEY)) {
            // Validate only a new write. Older installations with a shorter stored password remain
            // bootable and can update unrelated settings, but cannot save another weak password.
            ServerPasswordPatchValueSchema.parse(patchRecord[SERVER_PASSWORD_PATCH_KEY]);
        }
        if (Object.prototype.hasOwnProperty.call(patchRecord, SOCKET_PORT_PATCH_KEY)) {
            // The same for the local port: a new one must be 1024 or higher (macOS lets only root
            // listen on a lower loopback port), while a lower one stored by an older build still loads
            // (configSchema.ts keeps CONFIG_PORT_MIN) and other settings still save. The ZodError
            // becomes the usual fixed 400.
            SocketPortPatchValueSchema.parse(patchRecord[SOCKET_PORT_PATCH_KEY]);
        }
        if (Object.prototype.hasOwnProperty.call(patchRecord, SERVER_ADDRESS_PATCH_KEY)) {
            // Keep URL policy at the persistence boundary. A ZodError is intentional: admin
            // config surfaces map it to their fixed validation response without reflecting the URL.
            SecureServerAddressSchema.parse(patchRecord[SERVER_ADDRESS_PATCH_KEY]);
        }
        if (Object.prototype.hasOwnProperty.call(patchRecord, PROXY_SERVICE_PATCH_KEY)) {
            // Historical provider labels remain open-ended strings; null clears the setting, and
            // undefined is the internal deletion marker. Keep new writes strict here while an older
            // malformed passthrough row remains repairable.
            ProxyServicePatchValueSchema.parse(patchRecord[PROXY_SERVICE_PATCH_KEY]);
        }
        if (
            Object.prototype.hasOwnProperty.call(patchRecord, SMB_URL_PATCH_KEY) &&
            patchRecord[SMB_URL_PATCH_KEY] !== undefined
        ) {
            // A ZodError is intentional: both admin config surfaces already map that reviewed
            // class to their fixed 400 validation response without reflecting the submitted URL.
            CredentialFreeSmbUrlSchema.parse(patchRecord[SMB_URL_PATCH_KEY]);
        }
    }

    async #apply(patch: Partial<Config>, postCommit?: ConfigPostCommit): Promise<Config> {
        // Revision exhaustion is a pre-write failure. Never commit a value that cannot receive a
        // unique authority within this boot generation.
        if (this.#revision >= Number.MAX_SAFE_INTEGER) {
            throw new RangeError(CONFIG_REVISION_EXHAUSTED_MESSAGE);
        }
        const before = this.#store.getConfig();
        if (Object.prototype.hasOwnProperty.call(patch, "notifications")) {
            // `patch` is already this write's private copy, so replacing its value is safe.
            patch.notifications = mergeNotificationsPatch(
                before.notifications,
                patch.notifications
            ) as Config["notifications"];
        }
        const after = await this.#store.setConfig(patch);
        // Persistence is authoritative. Advance exactly once after its successful return, then
        // publish the matching retained config before any bus listener or post-commit callback can
        // observe the new authority.
        this.#revision += 1;
        this.#committedConfig = structuredClone(after);
        const authority = this.#authoritySnapshot();
        const changes = diffConfig(before, after);
        if (changes.length > 0) {
            try {
                // Storage has already committed. Aggregate logging is best-effort and cannot
                // interrupt the authoritative bus or post-commit publication that follows.
                this.#logger.info(`config changed; changed_count=${Math.min(changes.length, 100)}`);
            } catch {
                // A logger failure is contained here only; bus and postCommit errors still surface.
            }
            this.#bus.emit("config-changed", changes);
        }
        // Compatibility snapshots are synchronous projections of this exact commit. Publishing
        // before the FIFO turn resolves prevents a later eventless write from overtaking them.
        postCommit?.(after, authority);
        return after;
    }

    #authoritySnapshot(): Readonly<ConfigAuthority> {
        return Object.freeze({
            generation: this.#generation,
            revision: this.#revision
        });
    }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * `notifications` is the one nested config object. A patch that names it changes only the nested
 * fields it names, like a top-level key. A field the patch names, even as undefined, still
 * replaces or clears it; this is how the dedicated FCM and Web Push routes clear a secret.
 */
function mergeNotificationsPatch(current: Config["notifications"], patch: unknown): unknown {
    if (!isPlainRecord(patch)) return patch; // leave anything else to validation as today
    const base = structuredClone(current) as Record<string, unknown>;
    const merged: Record<string, unknown> = { ...base, ...patch };
    for (const key of ["fcm", "webpush"] as const) {
        const currentProvider = base[key];
        const patchedProvider = patch[key];
        if (isPlainRecord(currentProvider) && isPlainRecord(patchedProvider)) {
            merged[key] = { ...currentProvider, ...patchedProvider };
        }
    }
    return merged;
}

function diffConfig(before: Config, after: Config): ConfigChange[] {
    const keys = new Set<keyof Config>([
        ...(Object.keys(before) as (keyof Config)[]),
        ...(Object.keys(after) as (keyof Config)[])
    ]);
    const changes: ConfigChange[] = [];
    for (const key of keys) {
        const previous = before[key];
        const next = after[key];
        if (JSON.stringify(previous) !== JSON.stringify(next)) {
            changes.push({ key: String(key) });
        }
    }
    return changes;
}
