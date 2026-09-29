import { X509Certificate } from "node:crypto";
import { z } from "zod";
import { defineContractOperation, type Operation, type OperationErrorContract } from "../Operation";
import { SECRET_STORAGE_UNAVAILABLE_ERROR } from "../operationErrors";
import type { ConfigService } from "../../config/ConfigService";
import { DEFAULT_CONFIG, type Config } from "../../config/configSchema";
import { canonicalizeConfigPatch, toLegacyConfigResponse } from "../../config/configCompatibility";
import { sanitizeConfig } from "../../config/sanitize";
import { generateVapidKeys, type VapidKeys } from "../../notifications/webpush/vapid";
import type { FirebaseSetupService } from "../../notifications/fcm/FirebaseSetupService";
import type { Logger } from "../../core/logger";
import type { HealthStatus } from "../../core/lifecycle";
import { formatSafeErrorMetadata } from "../../core/safeError";
import type { HelperInjector } from "../../host-platform/HelperInjector";
import type { CloudflareDdns, DdnsSyncResult } from "../../networking/CloudflareDdns";
import type { ZrokTunnel } from "../../networking/ZrokTunnel";
import { normalizedCertificateHost, type TlsMaterial } from "../../networking/CertificateService";
import { getLanIpv4 } from "../../networking/lanAddress";
import {
    type ActivateLanResult,
    type AdminHealthResult,
    AdminDashboardEvents,
    AdminDashboardOperations,
    type ConfigAuthority,
    ConfigSnapshotResultSchema,
    FIREBASE_SETUP_MISSING_CLIENT_MESSAGE,
    FIREBASE_SETUP_START_FAILED_MESSAGE,
    type FirebaseSetupState,
    type CloudflareDdnsSyncResult,
    type FcmMutationResult,
    type GenerateVapidKeysResult,
    ISSUE_LETSENCRYPT_SUCCESS_FIXTURE,
    SanitizedConfigResultSchema,
    type IssueLetsEncryptInput,
    type IssueLetsEncryptResult,
    IssueLetsEncryptResultSchema,
    type ReinjectHelperResult,
    type SetFcmOAuthClientInput,
    type SetFcmOAuthClientResult,
    type SetFcmServiceAccountInput,
    type SetFcmServiceAccountResult,
    type StartFirebaseSetupResult,
    type WebPushMutationResult,
    type ZrokStartResult,
    isCanonicalGloballyPublicIpv4,
    isCanonicalRfc1918Ipv4,
    normalizeWebPushSubject,
    WEBPUSH_SUBJECT_VALIDATION_MESSAGE
} from "@bluebubbles/admin-contract";

const NoInput = z.object({}).passthrough();
const StrictNoInput = z.object({}).strict();
type ConfigUpdateEventName = typeof AdminDashboardEvents.configUpdate.name;
type ConfigSnapshotEventName = typeof AdminDashboardEvents.configSnapshot.name;
type ConfigEventName = ConfigUpdateEventName | ConfigSnapshotEventName;
type ConfigEventEmitter = (event: ConfigEventName, data: Record<string, unknown>) => void;

const UpdateConfigExampleInput = { socketPort: 4321, autoStartMethod: "login-item" } as const;
const UpdateConfigExampleOutput = SanitizedConfigResultSchema.parse(
    sanitizeConfig({ ...DEFAULT_CONFIG, ...UpdateConfigExampleInput })
);

const ServerStatusResultSchema = z
    .object({
        version: z.string().min(1),
        uptimeMs: z.number().int().nonnegative()
    })
    .strict();

type AdminHealthState = AdminHealthResult["state"];

/**
 * Summarize only code-owned classification fields. Detail prose is deliberately irrelevant to the
 * decision so a reporter cannot smuggle private data into readiness policy. Unknown legacy status
 * is conservative: failure is unhealthy, while success is degraded but still cannot prove ready.
 */
function summarizeAdminHealth(services: Readonly<Record<string, HealthStatus>>): {
    ready: boolean;
    state: AdminHealthState;
} {
    const statuses = Object.values(services);
    if (statuses.length === 0) return { ready: false, state: "unhealthy" };

    let ready = true;
    let state: AdminHealthState = "healthy";
    for (const status of statuses) {
        const classification = status.classification;
        if (!classification) {
            ready = false;
            if (!status.ok) state = "unhealthy";
            else if (state === "healthy") state = "degraded";
            continue;
        }

        if (classification.requirement === "required") {
            if (classification.state === "unhealthy") {
                ready = false;
                state = "unhealthy";
            } else if (classification.state === "degraded") {
                ready = false;
                if (state !== "unhealthy") state = "degraded";
            }
            continue;
        }

        // Optional failures remain visible without claiming the required daemon is unavailable.
        if (classification.state !== "healthy" && state === "healthy") state = "degraded";
    }
    return { ready, state };
}

const CONFIG_PATCH_VALIDATION_MESSAGE = "configuration patch validation failed";
const CONFIG_PATCH_VALIDATION_ERROR = {
    status: 400,
    description: "The configuration patch did not match the current schema.",
    type: "validation",
    retryable: false,
    exampleMessage: CONFIG_PATCH_VALIDATION_MESSAGE,
    fallbackMessage: CONFIG_PATCH_VALIDATION_MESSAGE
} as const satisfies OperationErrorContract;

const RETIRED_PRIVATE_API_CONFIG_KEYS = [
    "enablePrivateApi",
    "enable_private_api",
    "enableFtPrivateApi",
    "enable_ft_private_api"
] as const;

function requestsRetiredPrivateApiEnablement(input: Readonly<Record<string, unknown>>): boolean {
    return RETIRED_PRIVATE_API_CONFIG_KEYS.some(key => input[key] === true);
}

const WEBPUSH_SUBJECT_VALIDATION_ERROR = {
    status: 400,
    description: "The Web Push contact subject did not match the supported URI policy.",
    type: "validation",
    retryable: false,
    exampleMessage: WEBPUSH_SUBJECT_VALIDATION_MESSAGE,
    fallbackMessage: WEBPUSH_SUBJECT_VALIDATION_MESSAGE
} as const satisfies OperationErrorContract;

export const HELPER_REINJECT_FAILED_MESSAGE = "Failed to re-inject the helper. Try again.";
const HELPER_REINJECT_DEADLINE_MS = 5_000;
export const HELPER_REINJECT_ERROR = {
    status: 503,
    description: "The trusted helper could not be scheduled for re-injection.",
    type: "helper_reinject_failed",
    retryable: true,
    exampleMessage: HELPER_REINJECT_FAILED_MESSAGE,
    fallbackMessage: HELPER_REINJECT_FAILED_MESSAGE
} as const satisfies OperationErrorContract;

class HelperReinjectError extends Error {
    readonly status = 503;
    readonly type = "helper_reinject_failed";
    readonly retryable = true;

    constructor() {
        super(HELPER_REINJECT_FAILED_MESSAGE);
        this.name = "HelperReinjectError";
    }
}

type HelperReinjectHandle = Pick<HelperInjector, "isAvailable" | "refresh" | "reinject">;

export interface HelperReinjectionCoordinator {
    reinject(): Promise<ReinjectHelperResult>;
}

export interface HelperControlCoordinator extends HelperReinjectionCoordinator {
    refresh(): Promise<void>;
}

/** Serialize helper control, coalesce manual relaunches, and expose only fixed public failures. */
export function createHelperReinjectCoordinator(deps: {
    helperInjector: HelperReinjectHandle;
}): HelperControlCoordinator {
    let inFlight: {
        work: Promise<ReinjectHelperResult>;
        response: Promise<ReinjectHelperResult>;
    } | null = null;
    let tail: Promise<void> = Promise.resolve();

    const enqueue = <T>(action: () => Promise<T>): Promise<T> => {
        const work = tail.then(action);
        // Every admission keeps its own rejecting Promise, while the shared tail is normalized so
        // one failed refresh or re-injection cannot poison later helper-control work.
        tail = work.then(
            () => undefined,
            () => undefined
        );
        return work;
    };

    return {
        refresh(): Promise<void> {
            // Do not coalesce refreshes: a later config event may represent a newer toggle value
            // that an already-running refresh has passed.
            return enqueue(() => deps.helperInjector.refresh());
        },
        reinject(): Promise<ReinjectHelperResult> {
            if (inFlight) return inFlight.response;

            const controller = new AbortController();
            const work = enqueue(async (): Promise<ReinjectHelperResult> => {
                // The five-second caller deadline includes time spent behind an older refresh. A
                // timed-out queued request reaches its turn only to settle without helper effects.
                if (controller.signal.aborted) throw new HelperReinjectError();
                if (
                    !deps.helperInjector.isAvailable("Messages") &&
                    !deps.helperInjector.isAvailable("FaceTime")
                ) {
                    return {
                        success: false,
                        injected: [],
                        skipped: [],
                        unavailable_reason: "trusted_helper_unavailable"
                    };
                }

                const result = await deps.helperInjector.reinject(controller.signal);
                if (controller.signal.aborted) throw new HelperReinjectError();
                return {
                    success: true,
                    // The shared operation output schema remains the authority for target
                    // names, uniqueness, disjointness, and bounds. Do not silently repair
                    // malformed internal output into a plausible success.
                    injected: result.injected,
                    skipped: result.skipped,
                    unavailable_reason: null
                };
            });

            let responseFinished = false;
            let timer: ReturnType<typeof setTimeout> | null = null;
            const response = new Promise<ReinjectHelperResult>((resolve, reject) => {
                const finish = (
                    settle: () => void
                ): void => {
                    if (responseFinished) return;
                    responseFinished = true;
                    if (timer !== null) {
                        clearTimeout(timer);
                        timer = null;
                    }
                    settle();
                };

                timer = setTimeout(() => {
                    if (responseFinished) return;
                    // Close caller-visible settlement before abort listeners can settle work
                    // re-entrantly. The physical owner below remains until work really settles.
                    responseFinished = true;
                    timer = null;
                    controller.abort();
                    reject(new HelperReinjectError());
                }, HELPER_REINJECT_DEADLINE_MS);

                void work.then(
                    result => finish(() => resolve(result)),
                    () => finish(() => reject(new HelperReinjectError()))
                );
            });

            const owner = { work, response };
            inFlight = owner;
            void work.then(
                () => {
                    if (inFlight === owner) inFlight = null;
                },
                () => {
                    if (inFlight === owner) inFlight = null;
                }
            );
            return response;
        }
    };
}

export const LAN_ADDRESS_UNAVAILABLE_MESSAGE =
    "A LAN address is not currently available. Connect this Mac to the local network and try again.";
export const ZROK_STOP_FAILED_MESSAGE =
    "Zrok could not be stopped, so the LAN settings were not changed. Try again.";
export const LAN_ACTIVATION_PARTIAL_MESSAGE =
    "Zrok was stopped, but the LAN settings could not be saved. Review the settings and try again.";
export const ZROK_TIMEOUT_STOP_UNCONFIRMED_MESSAGE =
    "Zrok did not become ready, and its shutdown could not be confirmed. " +
    "The tunnel may still be publicly reachable; review the local Zrok process before trying again.";

export const ZROK_TIMEOUT_STOP_UNCONFIRMED_ERROR = {
    status: 503,
    description: "A timed-out Zrok launch could not be confirmed stopped.",
    type: "zrok_timeout_stop_unconfirmed",
    retryable: false,
    exampleMessage: ZROK_TIMEOUT_STOP_UNCONFIRMED_MESSAGE,
    fallbackMessage: ZROK_TIMEOUT_STOP_UNCONFIRMED_MESSAGE
} as const satisfies OperationErrorContract;

export const NETWORK_TRANSITION_ERRORS = [
    {
        status: 503,
        description: "The server cannot advertise a LAN URL because this Mac has no usable IPv4 address.",
        type: "lan_address_unavailable",
        retryable: true,
        exampleMessage: LAN_ADDRESS_UNAVAILABLE_MESSAGE,
        fallbackMessage: LAN_ADDRESS_UNAVAILABLE_MESSAGE
    },
    {
        status: 503,
        description: "The active Zrok share could not be confirmed stopped.",
        type: "zrok_stop_failed",
        retryable: true,
        exampleMessage: ZROK_STOP_FAILED_MESSAGE,
        fallbackMessage: ZROK_STOP_FAILED_MESSAGE
    },
    {
        status: 503,
        description: "Zrok stopped but the following LAN configuration commit failed.",
        type: "lan_activation_partial",
        retryable: true,
        exampleMessage: LAN_ACTIVATION_PARTIAL_MESSAGE,
        fallbackMessage: LAN_ACTIVATION_PARTIAL_MESSAGE
    }
] as const satisfies readonly OperationErrorContract[];

class NetworkTransitionError extends Error {
    readonly status = 503;

    constructor(
        readonly type:
            | "lan_address_unavailable"
            | "zrok_stop_failed"
            | "lan_activation_partial"
            | "zrok_timeout_stop_unconfirmed",
        message: string,
        readonly retryable = true
    ) {
        super(message);
        this.name = "NetworkTransitionError";
    }
}

type ZrokTransitionHandle = Pick<
    ZrokTunnel,
    "start" | "stop" | "isRunning" | "currentUrl" | "isAvailable" | "readinessStatus" | "waitForReadiness"
>;

export interface NetworkTransitionCoordinator {
    activateLan(): Promise<ActivateLanResult>;
    startZrok(): Promise<ZrokStartResult>;
    disableZrok(): Promise<Record<string, unknown>>;
    saveLanUrl(): Promise<Record<string, unknown>>;
    restartZrokIfRunning(): Promise<void>;
}

export interface NetworkTransitionDeps {
    configService: ConfigService;
    zrok: ZrokTransitionHandle;
    emit: ConfigEventEmitter;
    getLanIpv4?: () => string | null;
    logger?: Logger;
}

/** Serialize every operator-owned LAN/Zrok transition while leaving config persistence on its shared FIFO. */
export function createNetworkTransitionCoordinator(
    deps: NetworkTransitionDeps
): NetworkTransitionCoordinator {
    const resolveLanIpv4 = deps.getLanIpv4 ?? getLanIpv4;
    let transitionChain: Promise<void> = Promise.resolve();
    const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
        const task = transitionChain.then(work, work);
        transitionChain = task.then(
            () => undefined,
            () => undefined
        );
        return task;
    };
    const requireLanIpv4 = (): string => {
        let address: string | null = null;
        try {
            address = resolveLanIpv4();
        } catch {
            // The fixed error below is the only public result of resolver failure.
        }
        if (!isCanonicalRfc1918Ipv4(address)) {
            throw new NetworkTransitionError("lan_address_unavailable", LAN_ADDRESS_UNAVAILABLE_MESSAGE);
        }
        return address;
    };
    const transitionPatch = (patch: Record<string, unknown>): Partial<Config> =>
        canonicalizeConfigPatch(patch) as Partial<Config>;
    const warnCompatibilityPublicationFailure = (): void => {
        try {
            deps.logger?.warn("network transition compatibility event publication failed");
        } catch {
            // Logging is best-effort and must not escape the already-committed config write.
        }
    };
    const publishCommittedConfig = (
        committed: Config,
        authority: Readonly<ConfigAuthority>
    ): void => {
        if (!publishCommittedConfigEvents(deps.emit, committed, authority)) {
            // The config is already durable at this point. A best-effort compatibility broadcast
            // cannot truthfully turn that success into a partial persistence failure.
            warnCompatibilityPublicationFailure();
        }
    };
    const saveLanAddress = async (address: string): Promise<Config> =>
        deps.configService.updateFromCurrent(
            current => transitionPatch({ serverAddress: `http://${address}:${current.socketPort}` }),
            publishCommittedConfig
        );

    return {
        activateLan(): Promise<ActivateLanResult> {
            return enqueue(async () => {
                // Resolve and strictly validate before the first external side effect.
                const address = requireLanIpv4();
                try {
                    await deps.zrok.stop();
                } catch {
                    throw new NetworkTransitionError("zrok_stop_failed", ZROK_STOP_FAILED_MESSAGE);
                }

                let committed: Config;
                try {
                    committed = await deps.configService.updateFromCurrent(
                        current => transitionPatch({
                            serverAddress: `http://${address}:${current.socketPort}`,
                            proxyService: "lan-url",
                            tunnelProvider: "none",
                            enableZrok: false
                        }),
                        publishCommittedConfig
                    );
                } catch {
                    // Stopping a child process cannot be rolled back honestly. Report that partial
                    // outcome without publishing an event or claiming the old tunnel was restored.
                    throw new NetworkTransitionError("lan_activation_partial", LAN_ACTIVATION_PARTIAL_MESSAGE);
                }
                return {
                    success: true,
                    serverAddress: committed.serverAddress,
                    proxyService: "lan-url",
                    tunnelProvider: "none",
                    restartRequired: true
                };
            });
        },
        startZrok() {
            return enqueue(async () => {
                try {
                    await deps.zrok.start();
                } catch {
                    // Preserve the legacy status response; readiness classifies the failed start.
                }
                const observedReadiness = (await deps.zrok.waitForReadiness()).status;
                // `idle` is a pre-start observer state, not a completed launch outcome. A real
                // explicit start always advances it; classify a dependency that does not as error.
                const readiness = observedReadiness === "idle" ? "error" : observedReadiness;
                if (readiness === "timed_out") {
                    try {
                        await deps.zrok.stop();
                        if (deps.zrok.isRunning() || deps.zrok.currentUrl() !== null) {
                            throw new Error("shutdown was not confirmed");
                        }
                    } catch {
                        throw new NetworkTransitionError(
                            "zrok_timeout_stop_unconfirmed",
                            ZROK_TIMEOUT_STOP_UNCONFIRMED_MESSAGE,
                            false
                        );
                    }
                    return {
                        running: false,
                        url: null,
                        available: deps.zrok.isAvailable(),
                        readiness
                    };
                }
                return {
                    running: deps.zrok.isRunning(),
                    url: deps.zrok.currentUrl(),
                    available: deps.zrok.isAvailable(),
                    // Preserve the finite attempt outcome we awaited. A later live status may
                    // advance independently, especially after the supervisor schedules a retry.
                    readiness
                };
            });
        },
        disableZrok() {
            return enqueue(async () => {
                await deps.zrok.stop();
                const committed = await deps.configService.updateFromCurrent(
                    () => transitionPatch({ enableZrok: false, tunnelProvider: "none" }),
                    publishCommittedConfig
                );
                return legacyConfigEvent(committed);
            });
        },
        saveLanUrl() {
            return enqueue(async () => legacyConfigEvent(await saveLanAddress(requireLanIpv4())));
        },
        restartZrokIfRunning() {
            return enqueue(async () => {
                if (!deps.zrok.isRunning()) return;
                await deps.zrok.stop();
                await deps.zrok.start();
            });
        }
    };
}

export interface WebPushMutationCoordinator {
    generate(subject?: unknown): Promise<GenerateVapidKeysResult>;
    setSubject(subject: unknown): Promise<WebPushMutationResult>;
    disable(): Promise<WebPushMutationResult>;
}

export interface WebPushMutationDeps {
    configService: ConfigService;
    emit: ConfigEventEmitter;
    generateVapidKeys?: () => VapidKeys;
}

function requireWebPushSubject(value: unknown, allowAbsent: boolean): string | undefined {
    try {
        return normalizeWebPushSubject(value, { allowAbsent });
    } catch {
        throw Object.assign(new Error(WEBPUSH_SUBJECT_VALIDATION_MESSAGE), {
            status: WEBPUSH_SUBJECT_VALIDATION_ERROR.status,
            type: WEBPUSH_SUBJECT_VALIDATION_ERROR.type
        });
    }
}

function legacyConfigEvent(config: Config): Record<string, unknown> {
    const snapshot = toLegacyConfigResponse(sanitizeConfig(config));
    if (process.env.BBD_SKIP_SETUP === "1") {
        snapshot.setup_state = "complete";
        snapshot.tutorial_is_done = true;
    }
    return snapshot;
}

/** Publish both compatibility views independently after ConfigService has durably committed. */
function publishCommittedConfigEvents(
    emit: ConfigEventEmitter,
    committed: Config,
    authority: Readonly<ConfigAuthority>,
    legacyProjection: () => Record<string, unknown> | null = () => legacyConfigEvent(committed)
): boolean {
    let legacyPublished = false;
    try {
        const legacy = legacyProjection();
        if (legacy !== null) {
            emit(AdminDashboardEvents.configUpdate.name, legacy);
            legacyPublished = true;
        }
    } catch {
        // Compatibility publication is best-effort after the authoritative persistence commit.
    }

    try {
        const snapshot: Record<string, unknown> = {
            authority,
            config: sanitizeConfig(committed)
        };
        // Validate without publishing Zod's cloned output: the event must carry ConfigService's
        // exact frozen authority object and an independently detached credential-free projection.
        if (ConfigSnapshotResultSchema.safeParse(snapshot).success) {
            emit(AdminDashboardEvents.configSnapshot.name, snapshot);
        }
    } catch {
        // Snapshot projection and emission are independent from the legacy event and HTTP result.
    }
    return legacyPublished;
}

export const TLS_ISSUANCE_CONFLICT_MESSAGE =
    "A different Let's Encrypt issuance is already in progress.";
export const TLS_ISSUANCE_UNCONFIRMED_MESSAGE =
    "Let's Encrypt issuance could not be confirmed. Review HTTPS status before trying again.";
export const TLS_ISSUANCE_ERRORS = [
    {
        status: 409,
        description: TLS_ISSUANCE_CONFLICT_MESSAGE,
        type: "tls_issuance_conflict",
        retryable: true,
        exampleMessage: TLS_ISSUANCE_CONFLICT_MESSAGE,
        fallbackMessage: TLS_ISSUANCE_CONFLICT_MESSAGE
    },
    {
        status: 503,
        description: "Let's Encrypt issuance could not be confirmed.",
        type: "tls_issuance_unconfirmed",
        retryable: false,
        exampleMessage: TLS_ISSUANCE_UNCONFIRMED_MESSAGE,
        fallbackMessage: TLS_ISSUANCE_UNCONFIRMED_MESSAGE
    }
] as const satisfies readonly OperationErrorContract[];

class TlsIssuanceError extends Error {
    readonly status: 409 | 503;
    readonly type: "tls_issuance_conflict" | "tls_issuance_unconfirmed";
    readonly retryable: boolean;

    constructor(type: "tls_issuance_conflict" | "tls_issuance_unconfirmed") {
        const conflict = type === "tls_issuance_conflict";
        super(conflict ? TLS_ISSUANCE_CONFLICT_MESSAGE : TLS_ISSUANCE_UNCONFIRMED_MESSAGE);
        this.name = "TlsIssuanceError";
        this.status = conflict ? 409 : 503;
        this.type = type;
        this.retryable = conflict;
    }
}

export interface TlsIssuanceCoordinator {
    issue(input: IssueLetsEncryptInput): Promise<IssueLetsEncryptResult>;
}

export interface TlsIssuanceDeps {
    configService: ConfigService;
    emit: ConfigEventEmitter;
    issueCertificate: () => Promise<TlsMaterial>;
    status: () => IssueLetsEncryptResult["status"];
    logger?: Logger;
}

const TLS_ISSUANCE_RETIRED_ALIASES = [
    "tls_enabled",
    "tls_mode",
    "acme_email",
    "tls_domain",
    "acme_staging"
] as const;

function asTlsIssuanceError(error: unknown): TlsIssuanceError {
    try {
        if (error instanceof TlsIssuanceError) return error;
    } catch {
        // A hostile rejected Proxy cannot be allowed to escape the fixed uncertainty boundary.
    }
    return new TlsIssuanceError("tls_issuance_unconfirmed");
}

/**
 * Own the complete settings -> ACME -> observed runtime-status transition. Canonically identical
 * callers share one Promise; a different request cannot overwrite settings beneath active work.
 */
export function createTlsIssuanceCoordinator(deps: TlsIssuanceDeps): TlsIssuanceCoordinator {
    let active: { key: string; promise: Promise<IssueLetsEncryptResult> } | null = null;

    const publishCommittedConfig = (
        committed: Config,
        authority: Readonly<ConfigAuthority>
    ): void => {
        const legacyPublished = publishCommittedConfigEvents(
            deps.emit,
            committed,
            authority,
            () => {
                const withoutRetiredAliases = { ...committed } as Record<string, unknown>;
                for (const alias of TLS_ISSUANCE_RETIRED_ALIASES) delete withoutRetiredAliases[alias];
                return legacyConfigEvent(withoutRetiredAliases as Config);
            }
        );
        if (!legacyPublished) {
            try {
                deps.logger?.warn("TLS issuance compatibility event publication failed");
            } catch {
                // The settings are already committed. Logging and compatibility publication are
                // best-effort and cannot make the subsequent certificate result unknowable.
            }
        }
    };

    const perform = async (input: IssueLetsEncryptInput): Promise<IssueLetsEncryptResult> => {
        let stage: "config" | "certificate" | "result" = "config";
        try {
            const configuredHost = normalizedCertificateHost(input.domain);
            if (!configuredHost || configuredHost.kind === "ip") {
                throw new TlsIssuanceError("tls_issuance_unconfirmed");
            }
            await deps.configService.updateFromCurrent(
                () => canonicalizeConfigPatch({
                    tlsEnabled: true,
                    tlsMode: "letsencrypt",
                    acmeEmail: input.email,
                    tlsDomain: input.domain,
                    acmeStaging: input.staging
                }) as Partial<Config>,
                publishCommittedConfig
            );
            stage = "certificate";
            const material = await deps.issueCertificate();
            stage = "result";
            const expiryDate = new Date(new X509Certificate(material.cert).validTo);
            if (!Number.isFinite(expiryDate.getTime())) {
                throw new Error("certificate expiry is invalid");
            }
            const candidate: IssueLetsEncryptResult = {
                success: true,
                certExpiry: expiryDate.toISOString(),
                status: deps.status()
            };
            const checked = IssueLetsEncryptResultSchema.safeParse(candidate);
            if (!checked.success) throw new Error("issuance result is invalid");
            return checked.data;
        } catch (error) {
            try {
                deps.logger?.warn(
                    `TLS issuance failed; stage=${stage}; ${formatSafeErrorMetadata(error)}`
                );
            } catch {
                // Diagnostics must never replace the fixed uncertainty response or retain ownership.
            }
            throw asTlsIssuanceError(error);
        }
    };

    return {
        issue(input: IssueLetsEncryptInput): Promise<IssueLetsEncryptResult> {
            let canonical: IssueLetsEncryptInput;
            try {
                canonical = AdminDashboardOperations.issueLetsEncrypt.inputSchema.parse(input);
            } catch {
                return Promise.reject(new TlsIssuanceError("tls_issuance_unconfirmed"));
            }
            const key = JSON.stringify(canonical);
            if (active) {
                return active.key === key
                    ? active.promise
                    : Promise.reject(new TlsIssuanceError("tls_issuance_conflict"));
            }

            const owned = perform(canonical);
            active = { key, promise: owned };
            void owned.then(
                () => {
                    if (active?.promise === owned) active = null;
                },
                () => {
                    if (active?.promise === owned) active = null;
                }
            );
            return owned;
        }
    };
}

/** Apply the same strict fixed-error boundary to real coordinators and injected test adapters. */
export function executeTlsIssuance(
    coordinator: TlsIssuanceCoordinator,
    input: IssueLetsEncryptInput
): Promise<IssueLetsEncryptResult> {
    let pending: Promise<IssueLetsEncryptResult>;
    try {
        pending = coordinator.issue(input);
    } catch {
        return Promise.reject(new TlsIssuanceError("tls_issuance_unconfirmed"));
    }
    return Promise.resolve(pending).then(result => {
        try {
            const checked = IssueLetsEncryptResultSchema.safeParse(result);
            if (checked.success) return checked.data;
        } catch {
            // Custom accessors and proxies are classified identically to ordinary output drift.
        }
        throw new TlsIssuanceError("tls_issuance_unconfirmed");
    }, error => {
        throw asTlsIssuanceError(error);
    });
}

/** One late-bound operation: composition registers it only after live TLS status exists. */
export function buildTlsIssuanceOperations(deps: {
    tlsIssuance: TlsIssuanceCoordinator;
}): Operation[] {
    return [
        defineContractOperation({
            ...AdminDashboardOperations.issueLetsEncrypt,
            auth: true,
            adminOnly: true,
            input: AdminDashboardOperations.issueLetsEncrypt.inputSchema,
            outputSchema: AdminDashboardOperations.issueLetsEncrypt.outputSchema,
            errors: TLS_ISSUANCE_ERRORS,
            examples: [{
                name: "certificate-issued",
                input: {
                    email: "owner@example.test",
                    domain: "bb.example.test",
                    staging: true
                },
                output: ISSUE_LETSENCRYPT_SUCCESS_FIXTURE
            }],
            summary: "Issue and observe a Let's Encrypt certificate",
            handler: (_ctx, input) => executeTlsIssuance(deps.tlsIssuance, input)
        })
    ];
}

/** Share Web Push behavior between the first-class routes and retained compatibility channels. */
export function createWebPushMutationCoordinator(deps: WebPushMutationDeps): WebPushMutationCoordinator {
    const makeKeys = deps.generateVapidKeys ?? generateVapidKeys;

    return {
        async generate(subjectValue?: unknown): Promise<GenerateVapidKeysResult> {
            // Validate synchronously before cryptography, persistence, event emission, or queueing.
            const subject = requireWebPushSubject(subjectValue, true);
            let publicKey = "";
            await deps.configService.updateFromCurrent(
                current => {
                    const keys = makeKeys();
                    publicKey = keys.publicKey;
                    return {
                        notifications: {
                            ...current.notifications,
                            webpush: {
                                ...current.notifications.webpush,
                                enabled: true,
                                vapidPublicKey: keys.publicKey,
                                vapidPrivateKey: keys.privateKey,
                                vapidSubject: subject ?? current.notifications.webpush.vapidSubject ?? ""
                            }
                        }
                    };
                },
                (committed, authority) =>
                    publishCommittedConfigEvents(deps.emit, committed, authority)
            );
            return { success: true, publicKey };
        },
        async setSubject(subjectValue: unknown): Promise<WebPushMutationResult> {
            const subject = requireWebPushSubject(subjectValue, false) as string;
            await deps.configService.updateFromCurrent(current => ({
                notifications: {
                    ...current.notifications,
                    webpush: { ...current.notifications.webpush, vapidSubject: subject }
                }
            }));
            return { success: true };
        },
        async disable(): Promise<WebPushMutationResult> {
            await deps.configService.updateFromCurrent(
                current => ({
                    notifications: {
                        ...current.notifications,
                        webpush: { ...current.notifications.webpush, enabled: false }
                    }
                }),
                (committed, authority) =>
                    publishCommittedConfigEvents(deps.emit, committed, authority)
            );
            return { success: true };
        }
    };
}

export interface FcmFirebaseMutationCoordinator {
    setServiceAccount(input: SetFcmServiceAccountInput): Promise<SetFcmServiceAccountResult>;
    clearServiceAccount(): Promise<FcmMutationResult>;
    setOAuthClient(input: SetFcmOAuthClientInput): Promise<SetFcmOAuthClientResult>;
    startSetup(): Promise<StartFirebaseSetupResult>;
    getSetupStatus(): FirebaseSetupState;
    /** Automatic provisioning uses the same queue but preserves its historical eventless save. */
    saveProvisionedServiceAccount(input: SetFcmServiceAccountInput): Promise<void>;
}

export interface FcmFirebaseMutationDeps {
    configService: ConfigService;
    firebaseSetup: Pick<FirebaseSetupService, "begin" | "getState">;
    emit: ConfigEventEmitter;
    logger?: Logger;
}

/** Share one ordered FCM/Firebase implementation across typed routes and legacy adapters. */
export function createFcmFirebaseMutationCoordinator(
    deps: FcmFirebaseMutationDeps
): FcmFirebaseMutationCoordinator {
    let mutationChain: Promise<void> = Promise.resolve();
    const enqueue = <T>(work: () => Promise<T> | T): Promise<T> => {
        const task = mutationChain.then(work, work);
        mutationChain = task.then(
            () => undefined,
            () => undefined
        );
        return task;
    };
    const persistServiceAccount = async (
        input: SetFcmServiceAccountInput,
        emitConfigEvent: boolean
    ): Promise<void> => {
        await deps.configService.updateFromCurrent(
            current => ({
                notifications: {
                    ...current.notifications,
                    fcm: {
                        ...current.notifications.fcm,
                        enabled: true,
                        serviceAccount: {
                            project_id: input.projectId,
                            client_email: input.clientEmail,
                            private_key: input.privateKey
                        }
                    }
                }
            }),
            emitConfigEvent
                ? (committed, authority) =>
                    publishCommittedConfigEvents(deps.emit, committed, authority)
                : undefined
        );
    };

    return {
        setServiceAccount(input): Promise<SetFcmServiceAccountResult> {
            const owned = structuredClone(input);
            return enqueue(async () => {
                await persistServiceAccount(owned, true);
                return {
                    success: true,
                    projectId: owned.projectId,
                    clientEmail: owned.clientEmail
                };
            });
        },
        clearServiceAccount(): Promise<FcmMutationResult> {
            return enqueue(async () => {
                await deps.configService.updateFromCurrent(
                    current => ({
                        notifications: {
                            ...current.notifications,
                            fcm: {
                                ...current.notifications.fcm,
                                enabled: false,
                                serviceAccount: undefined
                            }
                        }
                    }),
                    (committed, authority) =>
                        publishCommittedConfigEvents(deps.emit, committed, authority)
                );
                return { success: true };
            });
        },
        setOAuthClient(input): Promise<SetFcmOAuthClientResult> {
            const owned = structuredClone(input);
            return enqueue(async () => {
                await deps.configService.updateFromCurrent(
                    current => ({
                        notifications: {
                            ...current.notifications,
                            fcm: {
                                ...current.notifications.fcm,
                                oauthClientId: owned.clientId,
                                oauthClientSecret: owned.clientSecret
                            }
                        }
                    }),
                    (committed, authority) =>
                        publishCommittedConfigEvents(deps.emit, committed, authority)
                );
                return { success: true, configured: Boolean(owned.clientId) };
            });
        },
        startSetup(): Promise<StartFirebaseSetupResult> {
            return enqueue(() => {
                const fcm = deps.configService.get().notifications.fcm;
                const clientId = typeof fcm.oauthClientId === "string" ? fcm.oauthClientId.trim() : "";
                if (!clientId) {
                    return { success: false, message: FIREBASE_SETUP_MISSING_CLIENT_MESSAGE };
                }
                const checked = AdminDashboardOperations.setFcmOAuthClient.inputSchema.safeParse({
                    clientId,
                    ...(fcm.oauthClientSecret === undefined
                        ? {}
                        : { clientSecret: fcm.oauthClientSecret })
                });
                if (!checked.success || !checked.data.clientId) {
                    return { success: false, message: FIREBASE_SETUP_START_FAILED_MESSAGE };
                }
                try {
                    const { url } = deps.firebaseSetup.begin({
                        clientId: checked.data.clientId,
                        clientSecret: checked.data.clientSecret
                    });
                    return { success: true, url };
                } catch (error) {
                    deps.logger?.warn(
                        `Firebase auto-setup start failed; ${formatSafeErrorMetadata(error)}`
                    );
                    return { success: false, message: FIREBASE_SETUP_START_FAILED_MESSAGE };
                }
            });
        },
        getSetupStatus(): FirebaseSetupState {
            return deps.firebaseSetup.getState();
        },
        saveProvisionedServiceAccount(input): Promise<void> {
            const owned = structuredClone(input);
            return enqueue(() => persistServiceAccount(owned, false));
        }
    };
}

export interface AdminOperationDeps {
    configService: ConfigService;
    emit: ConfigEventEmitter;
    /** Notify paired devices after a durable custom server-address save. */
    publishServerAddressRotation?: (url: string) => void;
    version: string;
    startedAt: number;
    now?: () => number;
    webPushMutations?: WebPushMutationCoordinator;
    fcmFirebaseMutations?: FcmFirebaseMutationCoordinator;
    firebaseSetup?: Pick<FirebaseSetupService, "begin" | "getState">;
    cloudflareDdns?: Pick<CloudflareDdns, "getPublicIp" | "syncOnce">;
    networkTransitions?: NetworkTransitionCoordinator;
    helperReinjection?: HelperReinjectionCoordinator;
    health: () => Promise<Record<string, HealthStatus>> | Record<string, HealthStatus>;
    logger?: Logger;
    generateVapidKeys?: () => VapidKeys;
}

function exactCloudflareDdnsResult(result: DdnsSyncResult): CloudflareDdnsSyncResult {
    if (!result.ok) {
        return result.changed
            ? { ok: false, changed: true, message: result.message }
            : { ok: false, changed: false, message: result.message };
    }
    if (!result.changed && result.ip === undefined && result.record === undefined) {
        return { ok: true, changed: false, message: result.message };
    }
    const ip = result.ip ?? "";
    const record = result.record ?? "";
    if (!result.changed) {
        return { ok: true, changed: false, ip, record, message: result.message };
    }
    return {
        ok: true,
        changed: true,
        ip,
        ...(result.previous === undefined ? {} : { previous: result.previous }),
        record,
        message: result.message
    };
}

/**
 * The privileged admin surface behind Electron main's closed, sender-validated IPC proxy.
 * Renderer JavaScript never receives the local-admin token; its ordinary HTTP/Socket traffic uses
 * the separate non-admin session and therefore cannot invoke these operations directly.
 */
export function buildAdminOperations(deps: AdminOperationDeps): Operation[] {
    const now = deps.now ?? (() => Date.now());
    const webPushMutations = deps.webPushMutations ?? createWebPushMutationCoordinator(deps);
    const fcmFirebaseMutations = deps.fcmFirebaseMutations ?? createFcmFirebaseMutationCoordinator({
        configService: deps.configService,
        emit: deps.emit,
        logger: deps.logger,
        firebaseSetup: deps.firebaseSetup ?? {
            begin: () => {
                throw new Error("Firebase setup is unavailable");
            },
            getState: () => ({ status: "idle" })
        }
    });
    const cloudflareDdns = deps.cloudflareDdns ?? {
        getPublicIp: async () => {
            throw new Error("Cloudflare DDNS is unavailable");
        },
        syncOnce: async () => ({
            ok: false,
            changed: false,
            message: "Cloudflare DDNS is unavailable while the service is stopped"
        })
    };
    const networkTransitions = deps.networkTransitions ?? createNetworkTransitionCoordinator({
        configService: deps.configService,
        emit: deps.emit,
        logger: deps.logger,
        getLanIpv4: () => null,
        zrok: {
            start: async () => undefined,
            stop: async () => undefined,
            isRunning: () => false,
            currentUrl: () => null,
            isAvailable: () => false,
            readinessStatus: () => "unavailable",
            waitForReadiness: async () => ({ status: "unavailable" })
        }
    });
    const helperReinjection = deps.helperReinjection ?? createHelperReinjectCoordinator({
        helperInjector: {
            isAvailable: () => false,
            refresh: async () => undefined,
            reinject: async () => ({ injected: [], skipped: [] })
        }
    });
    return [
        defineContractOperation({
            ...AdminDashboardOperations.updateConfig,
            auth: true,
            // The broad config lever: persists password, tokens, serverAddress, socketPort and
            // proxyService (which flips the daemon to a 0.0.0.0 bind on next boot). It must be
            // gated to the local channel exactly like the first-class config mutation that does
            // the same job — otherwise the shared password is enough to rewrite the server's own
            // credentials and lock the owner out. Reachable remotely because the Socket.IO
            // transport re-exposes every operation as an event, and the edge proxy can only
            // filter REST *paths* (audit 2026-07-30 #2).
            adminOnly: true,
            input: AdminDashboardOperations.updateConfig.inputSchema,
            outputSchema: AdminDashboardOperations.updateConfig.outputSchema,
            errors: [CONFIG_PATCH_VALIDATION_ERROR, SECRET_STORAGE_UNAVAILABLE_ERROR],
            examples: [
                {
                    name: "change-local-port-and-auto-start",
                    input: UpdateConfigExampleInput,
                    output: UpdateConfigExampleOutput
                }
            ],
            summary: "Update server configuration (runs the reconcile loop)",
            handler: async (_ctx, input) => {
                if (requestsRetiredPrivateApiEnablement(input)) {
                    throw Object.assign(new Error(CONFIG_PATCH_VALIDATION_MESSAGE), {
                        status: 400,
                        type: "validation"
                    });
                }
                let updated: Config;
                try {
                    const canonicalPatch = canonicalizeConfigPatch(input) as Partial<Config>;
                    const publishServerAddressRotation = Object.prototype.hasOwnProperty.call(
                        canonicalPatch,
                        "serverAddress"
                    );
                    updated = await deps.configService.update(
                        canonicalPatch,
                        (committed, authority) => {
                            // Keep the long-standing socket event wire shape stable for existing
                            // clients, but publish only the exact committed value after it passes
                            // the same strict public response contract used below.
                            publishCommittedConfigEvents(
                                deps.emit,
                                committed,
                                authority,
                                () => {
                                    const candidate = sanitizeConfig(committed);
                                    const checked = SanitizedConfigResultSchema.safeParse(candidate);
                                    return checked.success
                                        ? toLegacyConfigResponse(checked.data)
                                        : null;
                                }
                            );
                            if (publishServerAddressRotation && committed.serverAddress) {
                                try {
                                    deps.publishServerAddressRotation?.(committed.serverAddress);
                                } catch {
                                    // The address is already durable. A best-effort device prompt
                                    // cannot truthfully turn that successful save into a failure.
                                    try {
                                        deps.logger?.warn("server address rotation publication failed");
                                    } catch {
                                        // Logging is best-effort after the authoritative commit too.
                                    }
                                }
                            }
                        }
                    );
                } catch (error) {
                    if (error instanceof z.ZodError) {
                        throw Object.assign(new Error(CONFIG_PATCH_VALIDATION_MESSAGE), {
                            status: 400,
                            type: "validation"
                        });
                    }
                    throw error;
                }
                // Strip EVERY plaintext credential, not just the password (audit F9): the prior
                // `{ password, ...safe }` still returned the cloudflare/zrok tokens, the FCM
                // service-account private key, the OAuth client secret, and the VAPID private
                // key. sanitizeConfig is the one canonical strip the read path uses.
                const sanitized = sanitizeConfig(updated);
                // The shared executor still owns the authoritative response validation and its
                // fixed contract-violation boundary after the handler returns.
                return sanitized as z.input<typeof SanitizedConfigResultSchema>;
            }
        }),
        defineContractOperation({
            ...AdminDashboardOperations.generateVapidKeys,
            auth: true,
            adminOnly: true,
            input: AdminDashboardOperations.generateVapidKeys.inputSchema,
            outputSchema: AdminDashboardOperations.generateVapidKeys.outputSchema,
            errors: [WEBPUSH_SUBJECT_VALIDATION_ERROR, SECRET_STORAGE_UNAVAILABLE_ERROR],
            examples: [
                {
                    name: "rotate-and-enable-web-push",
                    input: { subject: "mailto:push@example.test" },
                    output: { success: true, publicKey: "BBD_PUBLIC_VAPID_KEY" }
                }
            ],
            summary: "Generate and securely store a new Web Push VAPID key pair",
            handler: (_ctx, input) => webPushMutations.generate(input.subject)
        }),
        defineContractOperation({
            ...AdminDashboardOperations.setWebPushSubject,
            auth: true,
            adminOnly: true,
            input: AdminDashboardOperations.setWebPushSubject.inputSchema,
            outputSchema: AdminDashboardOperations.setWebPushSubject.outputSchema,
            errors: [WEBPUSH_SUBJECT_VALIDATION_ERROR, SECRET_STORAGE_UNAVAILABLE_ERROR],
            examples: [
                {
                    name: "change-web-push-contact",
                    input: { subject: "https://example.test/push-contact" },
                    output: { success: true }
                }
            ],
            summary: "Set the Web Push VAPID contact subject",
            handler: (_ctx, input) => webPushMutations.setSubject(input.subject)
        }),
        defineContractOperation({
            ...AdminDashboardOperations.disableWebPush,
            auth: true,
            adminOnly: true,
            input: AdminDashboardOperations.disableWebPush.inputSchema,
            outputSchema: AdminDashboardOperations.disableWebPush.outputSchema,
            errors: [SECRET_STORAGE_UNAVAILABLE_ERROR],
            examples: [
                {
                    name: "disable-with-keys-retained",
                    input: {},
                    output: { success: true }
                }
            ],
            summary: "Disable Web Push while retaining its VAPID keys",
            handler: () => webPushMutations.disable()
        }),
        defineContractOperation({
            ...AdminDashboardOperations.setFcmServiceAccount,
            auth: true,
            adminOnly: true,
            input: AdminDashboardOperations.setFcmServiceAccount.inputSchema,
            outputSchema: AdminDashboardOperations.setFcmServiceAccount.outputSchema,
            errors: [SECRET_STORAGE_UNAVAILABLE_ERROR],
            examples: [
                {
                    name: "save-minimal-service-account",
                    input: {
                        projectId: "example-firebase-project",
                        clientEmail: "firebase-adminsdk@example-firebase-project.iam.gserviceaccount.com",
                        privateKey: "EXAMPLE_PRIVATE_KEY"
                    },
                    output: {
                        success: true,
                        projectId: "example-firebase-project",
                        clientEmail: "firebase-adminsdk@example-firebase-project.iam.gserviceaccount.com"
                    }
                }
            ],
            summary: "Save and enable an FCM service account",
            handler: (_ctx, input) => fcmFirebaseMutations.setServiceAccount(input)
        }),
        defineContractOperation({
            ...AdminDashboardOperations.clearFcmServiceAccount,
            auth: true,
            adminOnly: true,
            input: AdminDashboardOperations.clearFcmServiceAccount.inputSchema,
            outputSchema: AdminDashboardOperations.clearFcmServiceAccount.outputSchema,
            errors: [SECRET_STORAGE_UNAVAILABLE_ERROR],
            examples: [
                {
                    name: "disable-and-remove-service-account",
                    input: {},
                    output: { success: true }
                }
            ],
            summary: "Disable FCM and remove its stored service account",
            handler: () => fcmFirebaseMutations.clearServiceAccount()
        }),
        defineContractOperation({
            ...AdminDashboardOperations.setFcmOAuthClient,
            auth: true,
            adminOnly: true,
            input: AdminDashboardOperations.setFcmOAuthClient.inputSchema,
            outputSchema: AdminDashboardOperations.setFcmOAuthClient.outputSchema,
            errors: [SECRET_STORAGE_UNAVAILABLE_ERROR],
            examples: [
                {
                    name: "save-google-desktop-client",
                    input: { clientId: "example.apps.googleusercontent.com" },
                    output: { success: true, configured: true }
                }
            ],
            summary: "Save or clear the Google OAuth client used by automatic Firebase setup",
            handler: (_ctx, input) => fcmFirebaseMutations.setOAuthClient(input)
        }),
        defineContractOperation({
            ...AdminDashboardOperations.startFirebaseSetup,
            auth: true,
            adminOnly: true,
            input: AdminDashboardOperations.startFirebaseSetup.inputSchema,
            outputSchema: AdminDashboardOperations.startFirebaseSetup.outputSchema,
            examples: [
                {
                    name: "oauth-client-required",
                    input: {},
                    output: { success: false, message: FIREBASE_SETUP_MISSING_CLIENT_MESSAGE }
                }
            ],
            summary: "Start automatic Firebase provisioning through Google consent",
            handler: () => fcmFirebaseMutations.startSetup()
        }),
        defineContractOperation({
            ...AdminDashboardOperations.getFirebaseSetupStatus,
            auth: true,
            input: StrictNoInput,
            outputSchema: AdminDashboardOperations.getFirebaseSetupStatus.outputSchema,
            examples: [
                {
                    name: "no-active-setup",
                    input: {},
                    output: { status: "idle" }
                }
            ],
            summary: "Read automatic Firebase setup progress",
            handler: () => fcmFirebaseMutations.getSetupStatus()
        }),
        defineContractOperation({
            ...AdminDashboardOperations.getPublicIp,
            auth: true,
            deviceScopes: ["server:read"],
            input: StrictNoInput,
            outputSchema: AdminDashboardOperations.getPublicIp.outputSchema,
            examples: [
                {
                    name: "public-address-available",
                    input: {},
                    output: { ip: "8.8.4.4" }
                },
                {
                    name: "public-address-unavailable",
                    input: {},
                    output: { ip: null }
                }
            ],
            summary: "Read the server's current globally public IPv4 address",
            handler: async () => {
                try {
                    const ip = await cloudflareDdns.getPublicIp();
                    return { ip: isCanonicalGloballyPublicIpv4(ip) ? ip : null };
                } catch {
                    return { ip: null };
                }
            }
        }),
        defineContractOperation({
            ...AdminDashboardOperations.syncCloudflareDdns,
            auth: true,
            adminOnly: true,
            input: AdminDashboardOperations.syncCloudflareDdns.inputSchema,
            outputSchema: AdminDashboardOperations.syncCloudflareDdns.outputSchema,
            examples: [
                {
                    name: "record-updated",
                    input: {},
                    output: {
                        ok: true,
                        changed: true,
                        ip: "8.8.4.4",
                        previous: "1.1.1.1",
                        record: "bb.example.com",
                        message: "bb.example.com -> 8.8.4.4 (was 1.1.1.1)"
                    }
                },
                {
                    name: "previous-settings-updated",
                    input: {},
                    output: {
                        ok: false,
                        changed: true,
                        message: "Cloudflare DDNS updated the previous settings; sync again to apply the current settings"
                    }
                }
            ],
            summary: "Synchronize the configured Cloudflare dynamic DNS record now",
            handler: async () => exactCloudflareDdnsResult(await cloudflareDdns.syncOnce())
        }),
        defineContractOperation({
            ...AdminDashboardOperations.activateLan,
            auth: true,
            adminOnly: true,
            input: AdminDashboardOperations.activateLan.inputSchema,
            outputSchema: AdminDashboardOperations.activateLan.outputSchema,
            errors: NETWORK_TRANSITION_ERRORS,
            examples: [
                {
                    name: "switch-from-zrok-to-lan",
                    input: {},
                    output: {
                        success: true,
                        serverAddress: "http://192.168.50.12:1234",
                        proxyService: "lan-url",
                        tunnelProvider: "none",
                        restartRequired: true
                    }
                }
            ],
            summary: "Stop Zrok and persist the private LAN connection mode",
            handler: () => networkTransitions.activateLan()
        }),
        defineContractOperation({
            ...AdminDashboardOperations.startZrok,
            auth: true,
            adminOnly: true,
            input: AdminDashboardOperations.startZrok.inputSchema,
            outputSchema: AdminDashboardOperations.startZrok.outputSchema,
            errors: [ZROK_TIMEOUT_STOP_UNCONFIRMED_ERROR],
            examples: [
                {
                    name: "public-share-ready",
                    input: {},
                    output: {
                        running: true,
                        url: "https://share.example.test",
                        available: true,
                        readiness: "ready"
                    }
                },
                {
                    name: "readiness-timeout-stopped",
                    input: {},
                    output: {
                        running: false,
                        url: null,
                        available: true,
                        readiness: "timed_out"
                    }
                }
            ],
            summary: "Start the selected local Zrok profile and wait for a public-share outcome",
            handler: () => networkTransitions.startZrok()
        }),
        defineContractOperation({
            ...AdminDashboardOperations.reinjectHelper,
            auth: true,
            adminOnly: true,
            input: AdminDashboardOperations.reinjectHelper.inputSchema,
            outputSchema: AdminDashboardOperations.reinjectHelper.outputSchema,
            errors: [HELPER_REINJECT_ERROR],
            examples: [
                {
                    name: "trusted-helper-unavailable",
                    input: {},
                    output: {
                        success: false,
                        injected: [],
                        skipped: [],
                        unavailable_reason: "trusted_helper_unavailable"
                    }
                }
            ],
            summary: "Report legacy all-purpose Private API reinjection as unavailable",
            handler: () => helperReinjection.reinject()
        }),
        defineContractOperation({
            name: "admin-server-status",
            method: "GET",
            path: "/api/v1/admin/status",
            auth: true,
            deviceScopes: ["server:read"],
            input: NoInput,
            outputSchema: ServerStatusResultSchema,
            examples: [
                {
                    name: "running-daemon",
                    input: {},
                    output: { version: "2.0.15", uptimeMs: 5_000 }
                }
            ],
            summary: "Daemon status",
            handler: () => ({ version: deps.version, uptimeMs: Math.max(0, now() - deps.startedAt) })
        }),
        defineContractOperation({
            ...AdminDashboardOperations.getAdminHealth,
            auth: true,
            adminOnly: true,
            input: StrictNoInput,
            outputSchema: AdminDashboardOperations.getAdminHealth.outputSchema,
            examples: [
                {
                    name: "required-tls-healthy",
                    input: {},
                    output: {
                        ready: true,
                        state: "healthy",
                        services: {
                            tls: {
                                ok: true,
                                classification: { state: "healthy", requirement: "required" }
                            }
                        }
                    }
                }
            ],
            summary: "Local daemon subsystem health",
            handler: async () => {
                const reportedServices = await deps.health();
                const services = Object.fromEntries(
                    Object.entries(reportedServices).map(([name, status]) => [
                        name,
                        status.classification
                            ? { ok: status.ok, classification: status.classification }
                            : { ok: status.ok }
                    ])
                );
                return { ...summarizeAdminHealth(reportedServices), services };
            }
        })
    ];
}
