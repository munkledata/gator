import { createHash } from "node:crypto";
import { isIP } from "node:net";
import type { Logger } from "../core/logger";
import type { HealthRequirement, HealthStatus } from "../core/lifecycle";
import { formatSafeErrorMetadata } from "../core/safeError";
import {
    CLOUDFLARE_DDNS_DEFAULT_INTERVAL_SECONDS,
    normalizeCloudflareDdnsIntervalSeconds
} from "../config/cloudflareDdnsPolicy";
import {
    discardOutboundResponse,
    isPublicIpAddress,
    readBoundedResponseText,
    safeOutboundErrorCode,
    withOutboundTimeout,
    type OutboundResponseLike
} from "./outboundRequest";

/**
 * Cloudflare dynamic DNS.
 *
 * Keeps an `A` record (e.g. `bb.example.com`) pointed at the server's current public
 * IP, so a home/dynamic-IP server stays reachable on a custom domain. Detects the WAN
 * IP, looks up the zone + record via the Cloudflare API, and upserts only when the IP
 * or configured proxy mode changed. `fetch` is injected so the API + IP lookup are
 * unit-testable.
 *
 * The public IP comes from Cloudflare's own trace endpoint first and from ipify only as a
 * fallback. A new address reaches DNS only after two consecutive syncs saw the same address,
 * so one wrong or stale answer from an IP echo never rewrites the record: the first sighting
 * comes back as a pending result and the next sync applies it if the answer repeats.
 *
 * Default is DNS-only (grey-cloud, `proxied: false`): the record exposes the real IP so
 * clients can reach the server directly on its port — Cloudflare's HTTP proxy can't
 * forward the arbitrary port a Gator server listens on.
 */
export type DdnsFetch = (
    url: string,
    init?: {
        method?: string;
        headers?: Record<string, string>;
        body?: string;
        signal?: AbortSignal;
        redirect: "manual";
    }
) => Promise<OutboundResponseLike>;

type DdnsOperation =
    | "ipify_lookup"
    | "trace_lookup"
    | "zone_lookup"
    | "record_lookup"
    | "record_create"
    | "record_update";

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 1_000;
const MAX_SHUTDOWN_TIMEOUT_MS = 30_000;
const DDNS_UNAVAILABLE_MESSAGE = "Cloudflare DDNS is unavailable while the service is stopped";
const DDNS_SETTINGS_CHANGED_MESSAGE =
    "Cloudflare DDNS settings changed during sync; retry with the current settings";
const DDNS_PREVIOUS_SETTINGS_UPDATED_MESSAGE =
    "Cloudflare DDNS updated the previous settings; sync again to apply the current settings";
const DDNS_WRITE_OUTCOME_UNKNOWN_MESSAGE =
    "Cloudflare DDNS write outcome is unknown because confirmation was not received";

function boundedShutdownTimeout(value: number | undefined): number {
    if (!Number.isFinite(value)) return DEFAULT_SHUTDOWN_TIMEOUT_MS;
    return Math.max(1, Math.min(MAX_SHUTDOWN_TIMEOUT_MS, Math.trunc(value!)));
}

async function settlesWithin(task: Promise<unknown> | null, timeoutMs: number): Promise<boolean> {
    if (!task) return true;
    return await new Promise<boolean>(resolve => {
        const timer = setTimeout(() => resolve(false), timeoutMs);
        void Promise.resolve(task).then(
            () => {
                clearTimeout(timer);
                resolve(true);
            },
            () => {
                clearTimeout(timer);
                resolve(true);
            }
        );
    });
}

class CloudflareDdnsError extends Error {
    readonly code: string;
    readonly status?: number;

    constructor(message: string, code: string, status?: number) {
        super(message);
        this.name = "CloudflareDdnsError";
        this.code = code === "TIMEOUT" ? "ETIMEDOUT" : code;
        if (status !== undefined) this.status = httpStatus(status);
    }
}

class CloudflareDdnsSettingsChangedError extends Error {
    constructor() {
        super(DDNS_SETTINGS_CHANGED_MESSAGE);
        this.name = "CloudflareDdnsSettingsChangedError";
    }
}

function httpStatus(value: number): number {
    return Number.isInteger(value) && value >= 100 && value <= 999 ? value : 0;
}

function safeBoundaryCode(error: unknown): string {
    const outboundCode = safeOutboundErrorCode(error);
    if (outboundCode !== "NETWORK_ERROR") return outboundCode;
    const safeMetadata = formatSafeErrorMetadata(error);
    return /^code=([A-Z0-9_]+)(?:\s|$)/.exec(safeMetadata)?.[1] ?? outboundCode;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(record, key);
}

function ownValue(record: Record<string, unknown>, key: string): unknown {
    return hasOwn(record, key) ? record[key] : undefined;
}

function providerErrorCode(data: Record<string, unknown>): number | null {
    const errors = ownValue(data, "errors");
    if (!Array.isArray(errors)) return null;
    const first = errors[0];
    if (!isRecord(first)) return null;
    const code = ownValue(first, "code");
    return typeof code === "number" && Number.isSafeInteger(code) && code >= 0 ? code : null;
}

function ddnsError(
    operation: DdnsOperation | "public_ip_lookup" | "sync",
    code: string,
    status?: number,
    providerCode?: number | null
): CloudflareDdnsError {
    const statusMetadata = status === undefined ? "" : `; status=${httpStatus(status)}`;
    const providerMetadata = providerCode === null || providerCode === undefined
        ? ""
        : `; provider_code=${providerCode}`;
    return new CloudflareDdnsError(
        `Cloudflare DDNS request failed; operation=${operation}${statusMetadata}; code=${code}${providerMetadata}`,
        code,
        status
    );
}

export interface CloudflareDdnsSettings {
    enabled: boolean;
    apiToken: string;
    /** Full record name, e.g. `bb.example.com`. */
    record: string;
    /** Zone name, e.g. `example.com`. Derived from `record` (last two labels) if empty. */
    zone: string;
    proxied: boolean;
    intervalSeconds: number;
}

export interface DdnsSyncResult {
    ok: boolean;
    changed: boolean;
    /** Set when a new address was seen for the first time; the next sync must repeat it before DNS changes. */
    pending?: boolean;
    ip?: string;
    previous?: string;
    record?: string;
    message: string;
}

interface DdnsMutationIdentity {
    enabled: boolean;
    apiToken: string;
    record: string;
    zone: string;
    proxied: boolean;
}

interface DdnsSettingsSnapshot {
    settings: CloudflareDdnsSettings;
    identity: DdnsMutationIdentity;
    fingerprint: string;
}

interface DdnsSettledHealthOutcome {
    revision: number;
    configFingerprint: string;
    ok: boolean;
    pending: boolean;
}

interface DdnsGeneration {
    id: number;
    controller: AbortController;
    operations: Set<Promise<unknown>>;
    syncTail: Promise<void>;
    timer: ReturnType<typeof setTimeout> | null;
    tick: Promise<void> | null;
    syncRevision: number;
    lastSettledHealthOutcome: DdnsSettledHealthOutcome | null;
}

type DdnsLifecyclePhase = "new" | "running" | "stopping" | "stopped";

const CF_API = "https://api.cloudflare.com/client/v4";
/** Cloudflare's own echo of the caller's address: the same operator that holds the record. */
const TRACE_LOOKUP_URL = "https://1.1.1.1/cdn-cgi/trace";
/** Third-party echo, consulted only when the trace endpoint gives no usable answer. */
const IPIFY_LOOKUP_URL = "https://api.ipify.org?format=json";


function canonicalDnsName(value: string): string {
    return value.trim().replace(/\.$/, "").toLowerCase();
}

function effectiveZone(settings: CloudflareDdnsSettings): string {
    const configured = canonicalDnsName(settings.zone);
    if (configured) return configured;
    return canonicalDnsName(settings.record).split(".").slice(-2).join(".");
}

function snapshotSettings(settings: CloudflareDdnsSettings): DdnsSettingsSnapshot {
    const copied: CloudflareDdnsSettings = {
        enabled: settings.enabled === true,
        apiToken: typeof settings.apiToken === "string" ? settings.apiToken : "",
        record: typeof settings.record === "string" ? settings.record : "",
        zone: typeof settings.zone === "string" ? settings.zone : "",
        proxied: settings.proxied === true,
        intervalSeconds: settings.intervalSeconds
    };
    const identity: DdnsMutationIdentity = {
        enabled: copied.enabled,
        apiToken: copied.apiToken,
        record: canonicalDnsName(copied.record),
        zone: effectiveZone(copied),
        proxied: copied.proxied
    };
    return {
        settings: copied,
        identity,
        fingerprint: mutationIdentityFingerprint(identity)
    };
}

function mutationIdentityFingerprint(identity: DdnsMutationIdentity): string {
    return createHash("sha256")
        .update("bluebubbles-cloudflare-ddns-health-v1\0")
        .update(JSON.stringify([
            identity.enabled,
            identity.apiToken,
            identity.record,
            identity.zone,
            identity.proxied
        ]))
        .digest("hex");
}

function sameMutationIdentity(a: DdnsMutationIdentity, b: DdnsMutationIdentity): boolean {
    return a.enabled === b.enabled &&
        a.apiToken === b.apiToken &&
        a.record === b.record &&
        a.zone === b.zone &&
        a.proxied === b.proxied;
}

function newDdnsGeneration(id: number): DdnsGeneration {
    return {
        id,
        controller: new AbortController(),
        operations: new Set(),
        syncTail: Promise.resolve(),
        timer: null,
        tick: null,
        syncRevision: 0,
        lastSettledHealthOutcome: null
    };
}

function healthyDdnsHealth(detail: string, requirement: HealthRequirement): HealthStatus {
    return {
        ok: true,
        detail,
        classification: { state: "healthy", requirement }
    };
}

function unavailableDdnsHealth(
    state: "degraded" | "unhealthy",
    detail: string,
    requirement: HealthRequirement
): HealthStatus {
    return {
        ok: false,
        detail,
        classification: { state, requirement }
    };
}

export class CloudflareDdns {
    readonly #fetch: DdnsFetch;
    readonly #getSettings: () => CloudflareDdnsSettings;
    readonly #logger?: Logger;
    readonly #requestTimeoutMs: number;
    readonly #maxResponseBytes: number;
    readonly #shutdownTimeoutMs: number;
    #phase: DdnsLifecyclePhase = "new";
    #nextGenerationId = 1;
    #generation: DdnsGeneration = newDdnsGeneration(0);
    #stopInFlight: Promise<void> | null = null;
    /** The address the previous sync resolved; a change is applied only when a sync sees it twice in a row. */
    #lastSeenPublicIp: string | null = null;

    constructor(
        getSettings: () => CloudflareDdnsSettings,
        opts: {
            fetch?: DdnsFetch;
            logger?: Logger;
            requestTimeoutMs?: number;
            maxResponseBytes?: number;
            shutdownTimeoutMs?: number;
        } = {}
    ) {
        this.#getSettings = getSettings;
        this.#fetch = opts.fetch ?? globalThis.fetch;
        this.#logger = opts.logger?.child({ component: "cloudflare-ddns" });
        this.#requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
        this.#maxResponseBytes = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
        this.#shutdownTimeoutMs = boundedShutdownTimeout(opts.shutdownTimeoutMs);
    }

    /** Best-effort WAN IP: Cloudflare's trace endpoint first, ipify as a fallback. */
    getPublicIp(): Promise<string> {
        const generation = this.#admittedGeneration();
        if (!generation) {
            return Promise.reject(ddnsError("public_ip_lookup", "UNAVAILABLE"));
        }
        return this.#trackOperation(generation, async () => {
            if (!this.#generationAcceptsWork(generation)) {
                throw ddnsError("public_ip_lookup", "UNAVAILABLE");
            }
            return await this.#getPublicIp(generation.controller.signal);
        });
    }

    async #getPublicIp(signal?: AbortSignal): Promise<string> {
        try {
            const { response, text } = await this.#request("trace_lookup", TRACE_LOOKUP_URL, {}, signal);
            if (response.ok) {
                const ip = text.match(/^ip=(.+)$/m)?.[1]?.trim() ?? "";
                if (isIP(ip) === 4 && isPublicIpAddress(ip)) return ip;
            }
        } catch {
            if (signal?.aborted) throw ddnsError("public_ip_lookup", "CANCELLED");
            /* fall through to ipify */
        }
        if (signal?.aborted) throw ddnsError("public_ip_lookup", "CANCELLED");
        const { response, text } = await this.#request("ipify_lookup", IPIFY_LOOKUP_URL, {}, signal);
        if (!response.ok) {
            throw ddnsError("ipify_lookup", "HTTP_ERROR", response.status);
        }
        let data: unknown;
        try {
            data = JSON.parse(text);
        } catch {
            throw ddnsError("public_ip_lookup", "INVALID_RESPONSE");
        }
        const candidate = isRecord(data) ? ownValue(data, "ip") : undefined;
        const ip = typeof candidate === "string" ? candidate.trim() : "";
        if (isIP(ip) === 4 && isPublicIpAddress(ip)) return ip;
        throw ddnsError("public_ip_lookup", "INVALID_RESPONSE");
    }

    /** Resolve, compare, and upsert once. Never throws — failures come back as `ok: false`. */
    syncOnce(): Promise<DdnsSyncResult> {
        const generation = this.#admittedGeneration();
        if (!generation) return Promise.resolve(this.#unavailableSyncResult());
        const revision = ++generation.syncRevision;
        let snapshot: DdnsSettingsSnapshot;
        try {
            snapshot = snapshotSettings(this.#getSettings());
        } catch (error) {
            return this.#trackOperation(generation, async () => this.#syncFailure(error));
        }
        return this.#trackOperation(generation, async () => {
            if (!this.#generationAcceptsWork(generation)) return this.#unavailableSyncResult();
            const result = await this.#enqueueSync(generation, snapshot);
            this.#recordSettledHealthOutcome(
                generation,
                revision,
                snapshot.fingerprint,
                result.ok,
                result.pending === true
            );
            return result;
        });
    }

    async #enqueueSync(
        generation: DdnsGeneration,
        snapshot: DdnsSettingsSnapshot
    ): Promise<DdnsSyncResult> {
        const predecessor = generation.syncTail;
        const operation = (async (): Promise<DdnsSyncResult> => {
            const hasTurn = await this.#waitForSyncTurn(predecessor, generation.controller.signal);
            if (!hasTurn || !this.#generationAcceptsWork(generation)) {
                return this.#unavailableSyncResult();
            }
            return await this.#syncOnce(generation, snapshot);
        })();
        generation.syncTail = operation.then(
            () => undefined,
            () => undefined
        );
        return await operation;
    }

    async #waitForSyncTurn(predecessor: Promise<void>, signal: AbortSignal): Promise<boolean> {
        if (signal.aborted) return false;
        return await new Promise<boolean>(resolve => {
            let settled = false;
            const finish = (hasTurn: boolean): void => {
                if (settled) return;
                settled = true;
                signal.removeEventListener("abort", onAbort);
                resolve(hasTurn);
            };
            const onAbort = (): void => finish(false);
            signal.addEventListener("abort", onAbort, { once: true });
            void predecessor.then(
                () => finish(true),
                () => finish(true)
            );
        });
    }

    async #syncOnce(
        generation: DdnsGeneration,
        snapshot: DdnsSettingsSnapshot
    ): Promise<DdnsSyncResult> {
        const signal = generation.controller.signal;
        let mutationDispatched = false;
        try {
            this.#assertSyncCurrent(generation, snapshot.identity);
            const s = snapshot.settings;
            if (!s.enabled) return { ok: true, changed: false, message: "Cloudflare DDNS is disabled" };
            if (!s.apiToken || !s.record) {
                return { ok: false, changed: false, message: "Cloudflare DDNS needs an API token and a record name" };
            }
            let ip: string;
            try {
                ip = await this.#getPublicIp(signal);
            } catch (error) {
                this.#lastSeenPublicIp = null;
                throw error;
            }
            const confirmed = this.#lastSeenPublicIp === ip;
            this.#lastSeenPublicIp = ip;
            this.#assertSyncCurrent(generation, snapshot.identity);
            const zone = snapshot.identity.zone;
            const zoneId = await this.#zoneId(zone, s.apiToken, signal);
            this.#assertSyncCurrent(generation, snapshot.identity);
            const rec = await this.#findRecord(zoneId, s.record, s.apiToken, signal);
            this.#assertSyncCurrent(generation, snapshot.identity);

            if (rec && rec.content === ip && rec.proxied === s.proxied) {
                return { ok: true, changed: false, ip, record: s.record, message: `${s.record} already points at ${ip}` };
            }
            const proxyOnlyUpdate = rec !== null && rec.content === ip && rec.proxied !== s.proxied;
            if (!proxyOnlyUpdate && !confirmed) {
                return {
                    ok: true,
                    changed: false,
                    pending: true,
                    ip,
                    record: s.record,
                    message: `${s.record} will point at ${ip} once the next sync confirms the address`
                };
            }
            const previous: string | undefined = rec?.content;
            this.#assertSyncCurrent(generation, snapshot.identity);
            await this.#upsert(
                zoneId,
                rec?.id ?? null,
                s.record,
                ip,
                s.proxied,
                s.apiToken,
                signal,
                () => {
                    this.#assertSyncCurrent(generation, snapshot.identity);
                    mutationDispatched = true;
                }
            );
            if (!this.#generationAcceptsWork(generation)) throw ddnsError("sync", "CANCELLED");
            if (!this.#settingsMatch(snapshot.identity)) {
                return {
                    ok: false,
                    changed: true,
                    message: DDNS_PREVIOUS_SETTINGS_UPDATED_MESSAGE
                };
            }
            if (proxyOnlyUpdate) {
                return {
                    ok: true,
                    changed: true,
                    ip,
                    record: s.record,
                    message: `${s.record} already points at ${ip}; Cloudflare proxy mode updated`
                };
            }
            return {
                ok: true,
                changed: true,
                ip,
                previous,
                record: s.record,
                message: `${s.record} -> ${ip}${previous ? ` (was ${previous})` : ""}`
            };
        } catch (e) {
            if (mutationDispatched) return this.#unknownWriteSyncResult();
            if (!this.#generationAcceptsWork(generation)) {
                return this.#syncFailure(ddnsError("sync", "CANCELLED"));
            }
            if (e instanceof CloudflareDdnsSettingsChangedError || !this.#settingsMatch(snapshot.identity)) {
                return this.#settingsChangedSyncResult();
            }
            return this.#syncFailure(e);
        }
    }

    /** Sync now, then re-check on the configured interval. Reads settings fresh each tick. */
    start(): void {
        if (this.#phase === "running" || this.#phase === "stopping" || this.#stopInFlight) return;
        if (this.#phase === "stopped") {
            this.#generation = newDdnsGeneration(this.#nextGenerationId++);
        }
        this.#phase = "running";
        this.#launchTick(this.#generation);
    }

    #launchTick(generation: DdnsGeneration): void {
        if (!this.#isRunningGeneration(generation)) return;
        const operation = this.#tick(generation).catch(() => undefined);
        const tracked = operation.finally(() => {
            if (generation.tick === tracked) generation.tick = null;
        });
        generation.tick = tracked;
        void tracked.catch(() => undefined);
    }

    async #tick(generation: DdnsGeneration): Promise<void> {
        if (!this.#isRunningGeneration(generation)) return;
        try {
            const s = this.#getSettings();
            if (s.enabled && s.apiToken && s.record) {
                const r = await this.syncOnce();
                if (!this.#isRunningGeneration(generation)) return;
                if (!r.ok) this.#logger?.warn("cloudflare ddns sync failed; details=omitted");
                else if (r.changed) this.#logger?.info("cloudflare ddns sync completed; outcome=changed");
                else if (r.pending) {
                    this.#logger?.info("cloudflare ddns sync completed; outcome=pending-confirmation");
                }
            } else {
                this.#invalidateSettledHealthOutcome(generation);
            }
        } catch {
            if (this.#isRunningGeneration(generation)) {
                this.#invalidateSettledHealthOutcome(generation);
                this.#logger?.warn("cloudflare ddns sync failed; details=omitted");
            }
        }
        if (!this.#isRunningGeneration(generation)) return;
        let intervalSeconds: number;
        try {
            intervalSeconds = this.#getSettings().intervalSeconds;
        } catch {
            intervalSeconds = CLOUDFLARE_DDNS_DEFAULT_INTERVAL_SECONDS;
        }
        const secs = normalizeCloudflareDdnsIntervalSeconds(intervalSeconds);
        const timer = setTimeout(() => {
            if (generation.timer === timer) generation.timer = null;
            this.#launchTick(generation);
        }, secs * 1000);
        generation.timer = timer;
    }

    stop(): Promise<void> {
        if (this.#stopInFlight) return this.#stopInFlight;
        if (this.#phase === "stopped") return Promise.resolve();
        const generation = this.#generation;
        this.#phase = "stopping";
        if (generation.timer) clearTimeout(generation.timer);
        generation.timer = null;
        generation.controller.abort();
        const admitted = [...generation.operations];
        if (generation.tick) admitted.push(generation.tick);
        const drain = Promise.allSettled(admitted);
        const tracked = settlesWithin(drain, this.#shutdownTimeoutMs)
            .then(drained => {
                if (!drained) {
                    this.#logger?.warn(
                        `cloudflare ddns shutdown drain incomplete; outcome=timed-out; timeoutMs=${this.#shutdownTimeoutMs}`
                    );
                    throw new Error("Cloudflare DDNS shutdown did not complete");
                }
            })
            .finally(() => {
                if (this.#stopInFlight === tracked) {
                    this.#stopInFlight = null;
                    if (this.#phase === "stopping" && this.#generation === generation) {
                        this.#phase = "stopped";
                    }
                }
            });
        this.#stopInFlight = tracked;
        return tracked;
    }

    health(): HealthStatus {
        let snapshot: DdnsSettingsSnapshot;
        try {
            snapshot = snapshotSettings(this.#getSettings());
        } catch {
            return unavailableDdnsHealth(
                "unhealthy",
                "Cloudflare DDNS configuration is unavailable",
                "required"
            );
        }

        const generation = this.#generation;
        const phase = this.#phase;
        const ownsSchedule = phase === "running" &&
            (generation.timer !== null || generation.tick !== null);

        if (!snapshot.settings.enabled) {
            if (
                phase === "stopping" ||
                this.#stopInFlight !== null ||
                generation.operations.size > 0 ||
                (phase === "running" && !ownsSchedule)
            ) {
                return unavailableDdnsHealth(
                    "degraded",
                    "Cloudflare DDNS is settling",
                    "optional"
                );
            }
            return healthyDdnsHealth("Cloudflare DDNS is disabled", "optional");
        }

        if (snapshot.settings.apiToken.length === 0 || snapshot.identity.record.length === 0) {
            return unavailableDdnsHealth(
                "unhealthy",
                "Cloudflare DDNS configuration is incomplete",
                "required"
            );
        }
        if (phase === "stopping") {
            return unavailableDdnsHealth("degraded", "Cloudflare DDNS is stopping", "required");
        }
        if (!ownsSchedule) {
            return unavailableDdnsHealth("unhealthy", "Cloudflare DDNS is unavailable", "required");
        }

        const outcome = generation.lastSettledHealthOutcome;
        if (
            outcome === null ||
            outcome.revision !== generation.syncRevision ||
            outcome.configFingerprint !== snapshot.fingerprint
        ) {
            return unavailableDdnsHealth(
                "degraded",
                "Cloudflare DDNS sync is pending",
                "required"
            );
        }
        if (!outcome.ok) {
            return unavailableDdnsHealth(
                "degraded",
                "Cloudflare DDNS sync will retry",
                "required"
            );
        }
        if (outcome.pending) {
            return healthyDdnsHealth("Cloudflare DDNS is confirming a new public address", "required");
        }
        return healthyDdnsHealth("Cloudflare DDNS is synchronized", "required");
    }

    #admittedGeneration(): DdnsGeneration | null {
        const generation = this.#generation;
        return this.#generationAcceptsWork(generation) ? generation : null;
    }

    #generationAcceptsWork(generation: DdnsGeneration): boolean {
        return this.#generation === generation &&
            (this.#phase === "new" || this.#phase === "running") &&
            !generation.controller.signal.aborted;
    }

    #isRunningGeneration(generation: DdnsGeneration): boolean {
        return this.#generation === generation &&
            this.#phase === "running" &&
            !generation.controller.signal.aborted;
    }

    #trackOperation<T>(generation: DdnsGeneration, run: () => Promise<T>): Promise<T> {
        const tracked = Promise.resolve()
            .then(run)
            .finally(() => {
                generation.operations.delete(tracked);
            });
        generation.operations.add(tracked);
        return tracked;
    }

    #recordSettledHealthOutcome(
        generation: DdnsGeneration,
        revision: number,
        configFingerprint: string,
        ok: boolean,
        pending: boolean
    ): void {
        if (!this.#generationAcceptsWork(generation)) return;
        const current = generation.lastSettledHealthOutcome;
        if (current !== null && current.revision >= revision) return;
        generation.lastSettledHealthOutcome = {
            revision,
            configFingerprint,
            ok,
            pending
        };
    }

    #invalidateSettledHealthOutcome(generation: DdnsGeneration): void {
        if (!this.#isRunningGeneration(generation)) return;
        generation.syncRevision += 1;
        generation.lastSettledHealthOutcome = null;
    }

    #settingsMatch(expected: DdnsMutationIdentity): boolean {
        try {
            return sameMutationIdentity(expected, snapshotSettings(this.#getSettings()).identity);
        } catch {
            return false;
        }
    }

    #assertSyncCurrent(generation: DdnsGeneration, expected: DdnsMutationIdentity): void {
        if (!this.#generationAcceptsWork(generation)) throw ddnsError("sync", "CANCELLED");
        if (!this.#settingsMatch(expected)) throw new CloudflareDdnsSettingsChangedError();
    }

    #unavailableSyncResult(): DdnsSyncResult {
        return { ok: false, changed: false, message: DDNS_UNAVAILABLE_MESSAGE };
    }

    #settingsChangedSyncResult(): DdnsSyncResult {
        return { ok: false, changed: false, message: DDNS_SETTINGS_CHANGED_MESSAGE };
    }

    #unknownWriteSyncResult(): DdnsSyncResult {
        return { ok: false, changed: false, message: DDNS_WRITE_OUTCOME_UNKNOWN_MESSAGE };
    }

    #syncFailure(error: unknown): DdnsSyncResult {
        return {
            ok: false,
            changed: false,
            message: error instanceof CloudflareDdnsError
                ? error.message
                : ddnsError("sync", safeBoundaryCode(error)).message
        };
    }

    async #request(
        operation: DdnsOperation,
        url: string,
        init: { method?: string; headers?: Record<string, string>; body?: string } = {},
        signal?: AbortSignal,
        beforeDispatch?: () => void
    ): Promise<{ response: Awaited<ReturnType<DdnsFetch>>; text: string }> {
        try {
            return await withOutboundTimeout(this.#requestTimeoutMs, async requestSignal => {
                beforeDispatch?.();
                const response = await this.#fetch(url, {
                    ...init,
                    signal: requestSignal,
                    redirect: "manual"
                });
                if (!response.ok) {
                    await discardOutboundResponse(response);
                    return { response, text: "" };
                }
                return {
                    response,
                    text: await readBoundedResponseText(response, this.#maxResponseBytes)
                };
            }, signal);
        } catch (error) {
            if (error instanceof CloudflareDdnsSettingsChangedError) throw error;
            throw ddnsError(operation, safeBoundaryCode(error));
        }
    }

    async #cf(
        path: string,
        token: string,
        operation: DdnsOperation,
        init: { method?: string; body?: string } = {},
        signal?: AbortSignal,
        beforeDispatch?: () => void
    ): Promise<Record<string, unknown>> {
        const { response, text } = await this.#request(
            operation,
            `${CF_API}${path}`,
            {
                method: init.method ?? "GET",
                headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
                body: init.body
            },
            signal,
            beforeDispatch
        );
        if (!response.ok) {
            throw ddnsError(operation, "HTTP_ERROR", response.status);
        }
        let data: unknown;
        try {
            data = text ? JSON.parse(text) : null;
        } catch {
            throw ddnsError(operation, "INVALID_RESPONSE", response.status);
        }
        if (!isRecord(data)) {
            throw ddnsError(operation, "INVALID_RESPONSE", response.status);
        }
        const success = ownValue(data, "success");
        if (typeof success !== "boolean") {
            throw ddnsError(operation, "INVALID_RESPONSE", response.status);
        }
        if (!success) {
            throw ddnsError(
                operation,
                "API_REJECTED",
                response.status,
                providerErrorCode(data)
            );
        }
        return data;
    }

    async #zoneId(zone: string, token: string, signal?: AbortSignal): Promise<string> {
        const data = await this.#cf(`/zones?name=${encodeURIComponent(zone)}`, token, "zone_lookup", {}, signal);
        const result = ownValue(data, "result");
        if (!Array.isArray(result)) {
            throw ddnsError("zone_lookup", "INVALID_RESPONSE");
        }
        if (result.length === 0) {
            throw ddnsError("zone_lookup", "ZONE_NOT_FOUND");
        }
        if (result.length !== 1) throw ddnsError("zone_lookup", "INVALID_RESPONSE");
        const zoneResult = result[0];
        if (!isRecord(zoneResult)) throw ddnsError("zone_lookup", "INVALID_RESPONSE");
        const zoneId = ownValue(zoneResult, "id");
        if (typeof zoneId !== "string" || !zoneId) throw ddnsError("zone_lookup", "INVALID_RESPONSE");
        return zoneId;
    }

    async #findRecord(
        zoneId: string,
        name: string,
        token: string,
        signal?: AbortSignal
    ): Promise<{ id: string; content: string; proxied: boolean } | null> {
        const data = await this.#cf(
            `/zones/${encodeURIComponent(zoneId)}/dns_records?type=A&name=${encodeURIComponent(name)}`,
            token,
            "record_lookup",
            {},
            signal
        );
        const result = ownValue(data, "result");
        if (!Array.isArray(result) || result.length > 1) {
            throw ddnsError("record_lookup", "INVALID_RESPONSE");
        }
        const record = result[0];
        if (record === undefined) return null;
        if (!isRecord(record)) throw ddnsError("record_lookup", "INVALID_RESPONSE");
        const id = ownValue(record, "id");
        const type = ownValue(record, "type");
        const recordName = ownValue(record, "name");
        const content = ownValue(record, "content");
        const recordProxied = ownValue(record, "proxied");
        if (
            typeof id !== "string" ||
            !id ||
            type !== "A" ||
            typeof recordName !== "string" ||
            canonicalDnsName(recordName) !== canonicalDnsName(name) ||
            typeof content !== "string" ||
            isIP(content) !== 4 ||
            typeof recordProxied !== "boolean"
        ) {
            throw ddnsError("record_lookup", "INVALID_RESPONSE");
        }
        return { id, content, proxied: recordProxied };
    }

    async #upsert(
        zoneId: string,
        recordId: string | null,
        name: string,
        ip: string,
        proxied: boolean,
        token: string,
        signal?: AbortSignal,
        beforeDispatch?: () => void
    ): Promise<void> {
        const body = JSON.stringify({ type: "A", name, content: ip, proxied, ttl: 1 });
        const encodedZoneId = encodeURIComponent(zoneId);
        const data = recordId
            ? await this.#cf(
                `/zones/${encodedZoneId}/dns_records/${encodeURIComponent(recordId)}`,
                token,
                "record_update",
                { method: "PUT", body },
                signal,
                beforeDispatch
            )
            : await this.#cf(
                `/zones/${encodedZoneId}/dns_records`,
                token,
                "record_create",
                { method: "POST", body },
                signal,
                beforeDispatch
            );
        const result = ownValue(data, "result");
        if (!isRecord(result)) {
            throw ddnsError(recordId ? "record_update" : "record_create", "INVALID_RESPONSE");
        }
        const resultId = ownValue(result, "id");
        const resultType = ownValue(result, "type");
        const resultName = ownValue(result, "name");
        const resultContent = ownValue(result, "content");
        const resultProxied = ownValue(result, "proxied");
        if (
            typeof resultId !== "string" ||
            !resultId ||
            (recordId !== null && resultId !== recordId) ||
            resultType !== "A" ||
            typeof resultName !== "string" ||
            canonicalDnsName(resultName) !== canonicalDnsName(name) ||
            resultContent !== ip ||
            resultProxied !== proxied
        ) {
            throw ddnsError(recordId ? "record_update" : "record_create", "INVALID_RESPONSE");
        }
    }
}
