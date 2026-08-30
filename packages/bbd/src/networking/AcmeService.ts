import { X509Certificate } from "node:crypto";
import type { Logger } from "../core/logger";
import {
    ensureOwnerOnlyDirectory,
    readOwnerOnlyFileBuffer,
    writeOwnerOnlyFileAtomic,
    type OwnerOnlyDirectory
} from "../core/ownerOnlyFs";
import { formatSafeErrorMetadata } from "../core/safeError";
import {
    AcmeClient,
    canonicalAcmeDirectoryUrl,
    isReviewedAcmeRequestError,
    type AcmeFetch
} from "./acme/AcmeClient";
import { generateAccountKeyPem, loadAccountKey } from "./acme/jws";
import {
    CloudflareDns01,
    isReviewedCloudflareDnsError,
    type CfFetch
} from "./CloudflareDns01";
import {
    assertMatchingTlsPair,
    certificateMatchesConfiguredHost,
    normalizedCertificateHost,
    type CertificateService,
    type TlsMaterial
} from "./CertificateService";

export interface AcmeSettings {
    /** True when tlsMode === "letsencrypt". */
    enabled: boolean;
    email: string;
    domain: string;
    directoryUrl: string;
    cloudflareToken: string;
    cloudflareZone: string;
    /** Renew this many days before expiry (default 30). */
    renewDaysBefore?: number;
    /** Seconds to wait for the TXT record to propagate before asking the CA to validate. */
    propagationSeconds?: number;
}

export interface AcmeServiceDeps {
    /** Directory holding the persisted ACME account key + issued cert/key. */
    certsDir: string;
    settings: () => AcmeSettings;
    cert: CertificateService;
    logger: Logger;
    /** ACME HTTP transport (default global fetch). */
    fetch?: AcmeFetch;
    /** Cloudflare HTTP transport (default global fetch). */
    cfFetch?: CfFetch;
    /** Injectable delay (tests pass a no-op). The optional signal lets owned waits stop promptly. */
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    /** Finite budget for draining an issuance accepted before stop. Default 1 second. */
    shutdownTimeoutMs?: number;
    /** Called with fresh material after a (re)issue, so the TLS listener can hot-reload. */
    onCert?: (material: TlsMaterial) => void;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const ACCOUNT_FILE = "acme-account.pem";
const CERT_FILE = "le-cert.pem";
const KEY_FILE = "le-key.pem";
const MATERIAL_FILE = "le-material.json";
const LEGACY_MATERIAL_RECORD_VERSION = 1;
const MATERIAL_RECORD_VERSION = 2;
const PERSISTED_ACME_FILE_MAX_BYTES = 128 * 1024;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 1_000;
const MAX_SHUTDOWN_TIMEOUT_MS = 30_000;
const DEFAULT_RENEW_DAYS_BEFORE = 30;

function readPersistedAcmeText(directory: OwnerOnlyDirectory, fileName: string): string | null {
    const contents = readOwnerOnlyFileBuffer(directory, fileName, PERSISTED_ACME_FILE_MAX_BYTES);
    return contents?.toString("utf8") ?? null;
}

class AcmeServiceError extends Error {
    constructor(message: string, readonly code: string) {
        super(message);
        this.name = "AcmeServiceError";
    }
}

function lifecycleCancelledError(): AcmeServiceError {
    return new AcmeServiceError("ACME certificate operation cancelled", "CANCELLED");
}

function issuanceSettingsChangedError(): AcmeServiceError {
    return new AcmeServiceError("ACME certificate settings changed during issuance", "SETTINGS_CHANGED");
}

function boundedShutdownTimeout(value: number | undefined): number {
    if (!Number.isFinite(value)) return DEFAULT_SHUTDOWN_TIMEOUT_MS;
    return Math.max(1, Math.min(MAX_SHUTDOWN_TIMEOUT_MS, Math.trunc(value!)));
}

function snapshotSettings(settings: AcmeSettings): AcmeSettings {
    return { ...settings };
}

function sameIssuanceSettings(left: AcmeSettings, right: AcmeSettings): boolean {
    const leftHost = normalizedCertificateHost(left.domain);
    const rightHost = normalizedCertificateHost(right.domain);
    const sameHost = leftHost && rightHost
        ? leftHost.kind === rightHost.kind && leftHost.value === rightHost.value
        : left.domain === right.domain;
    return Boolean(sameHost) &&
        left.enabled === right.enabled &&
        left.email === right.email &&
        left.directoryUrl === right.directoryUrl &&
        left.cloudflareToken === right.cloudflareToken &&
        left.cloudflareZone === right.cloudflareZone &&
        left.propagationSeconds === right.propagationSeconds;
}

function matchingMaterialOrNull(material: TlsMaterial): TlsMaterial | null {
    try {
        assertMatchingTlsPair(material);
        return material;
    } catch {
        return null;
    }
}

interface ParsedMaterialRecord {
    material: TlsMaterial;
    directoryUrl: string | null;
}

function parseMaterialRecord(contents: Buffer): ParsedMaterialRecord | null {
    try {
        const parsed: unknown = JSON.parse(contents.toString("utf8"));
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
        const record = parsed as Record<string, unknown>;
        const keys = Object.keys(record).sort();
        if (record.version === LEGACY_MATERIAL_RECORD_VERSION) {
            if (
                keys.length !== 3 ||
                keys[0] !== "cert" ||
                keys[1] !== "key" ||
                keys[2] !== "version" ||
                typeof record.cert !== "string" ||
                typeof record.key !== "string"
            ) {
                return null;
            }
            const material = matchingMaterialOrNull({ cert: record.cert, key: record.key });
            return material ? { material, directoryUrl: null } : null;
        }
        if (
            keys.length !== 4 ||
            keys[0] !== "cert" ||
            keys[1] !== "directoryUrl" ||
            keys[2] !== "key" ||
            keys[3] !== "version" ||
            record.version !== MATERIAL_RECORD_VERSION ||
            typeof record.cert !== "string" ||
            typeof record.key !== "string" ||
            typeof record.directoryUrl !== "string" ||
            canonicalAcmeDirectoryUrl(record.directoryUrl) !== record.directoryUrl
        ) {
            return null;
        }
        const material = matchingMaterialOrNull({ cert: record.cert, key: record.key });
        return material ? { material, directoryUrl: record.directoryUrl } : null;
    } catch {
        return null;
    }
}

function serializeMaterialRecord(material: TlsMaterial, directoryUrl: string): string {
    return JSON.stringify({
        version: MATERIAL_RECORD_VERSION,
        directoryUrl,
        cert: material.cert,
        key: material.key
    });
}

/** Collapse arbitrary OpenSSL/filesystem/callback failures before they reach an API caller. */
function reviewedIssueError(error: unknown): Error {
    if (error instanceof AcmeServiceError) return error;
    if (isReviewedAcmeRequestError(error) || isReviewedCloudflareDnsError(error)) return error;
    const safeMetadata = formatSafeErrorMetadata(error);
    const code = /^code=([A-Z0-9_]+)(?:\s|$)/.exec(safeMetadata)?.[1] ?? "INTERNAL_ERROR";
    return new AcmeServiceError(`ACME certificate operation failed; code=${code}`, code);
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

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(lifecycleCancelledError());
    return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        const onAbort = (): void => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            reject(lifecycleCancelledError());
        };
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

/**
 * Obtains and auto-renews a Let's Encrypt certificate using the dns-01 challenge over the
 * Cloudflare API (same token/zone as DDNS). Persists the ACME account key and the issued
 * cert/key under certsDir, renews ahead of expiry, and hot-reloads the running HTTPS
 * listener via {@link AcmeServiceDeps.onCert} so renewal needs no restart.
 */
export class AcmeService {
    readonly #deps: AcmeServiceDeps;
    readonly #fetch?: AcmeFetch;
    readonly #cfFetch?: CfFetch;
    readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
    readonly #logger: Logger;
    readonly #directory: OwnerOnlyDirectory;
    readonly #shutdownTimeoutMs: number;
    #timer: ReturnType<typeof setInterval> | null = null;
    #issueInFlight: Promise<TlsMaterial> | null = null;
    #issueInFlightSettings: AcmeSettings | null = null;
    #issueAbort: AbortController | null = null;
    #stopped = false;
    #stopInFlight: Promise<void> | null = null;

    constructor(deps: AcmeServiceDeps) {
        this.#deps = deps;
        this.#fetch = deps.fetch;
        this.#cfFetch = deps.cfFetch;
        this.#sleep = deps.sleep ?? defaultSleep;
        this.#logger = deps.logger.child({ component: "AcmeService" });
        this.#shutdownTimeoutMs = boundedShutdownTimeout(deps.shutdownTimeoutMs);
        // Pin the app-owned directory's inode for this service lifetime. Every later helper call
        // re-verifies that identity, so a path swap cannot redirect PEM reads or writes.
        this.#directory = ensureOwnerOnlyDirectory(deps.certsDir);
    }

    #currentMaterialRecord(): ParsedMaterialRecord | null {
        const record = readOwnerOnlyFileBuffer(
            this.#directory,
            MATERIAL_FILE,
            PERSISTED_ACME_FILE_MAX_BYTES
        );
        // A present record is authoritative. Malformed or mismatched active material must never
        // silently roll back to an older legacy pair.
        if (record !== null) return parseMaterialRecord(record);

        // Legacy upgrade compatibility: read both names even when one is missing so a
        // substitution at either path is rejected, but never return a mismatched pair.
        const cert = readPersistedAcmeText(this.#directory, CERT_FILE);
        const key = readPersistedAcmeText(this.#directory, KEY_FILE);
        if (cert === null || key === null) return null;
        const material = matchingMaterialOrNull({ cert, key });
        return material ? { material, directoryUrl: null } : null;
    }

    /** The currently-issued material, or null if none on disk. Provenance is retained internally. */
    currentMaterial(): TlsMaterial | null {
        return this.#currentMaterialRecord()?.material ?? null;
    }

    /** Expiry of the issued cert, or null if there is none / it can't be parsed. */
    expiry(): Date | null {
        const m = this.currentMaterial();
        if (!m) return null;
        try {
            return new Date(new X509Certificate(m.cert).validTo);
        } catch {
            return null;
        }
    }

    #materialIsReusable(
        material: TlsMaterial,
        settings: AcmeSettings,
        enforceRenewalWindow = true
    ): boolean {
        try {
            assertMatchingTlsPair(material);
            const certificate = new X509Certificate(material.cert);
            const configuredHost = normalizedCertificateHost(settings.domain);
            // This client owns only Cloudflare DNS-01. Let’s Encrypt IP certificates require
            // HTTP-01 or TLS-ALPN-01 plus the short-lived profile, none of which this service owns.
            if (!configuredHost || configuredHost.kind === "ip") return false;
            const validFrom = new Date(certificate.validFrom).getTime();
            const validTo = new Date(certificate.validTo).getTime();
            const now = Date.now();
            if (!Number.isFinite(now) || !Number.isFinite(validFrom) || !Number.isFinite(validTo)) return false;
            if (now < validFrom || now >= validTo) return false;
            if (!certificateMatchesConfiguredHost(certificate, settings.domain)) return false;

            if (!enforceRenewalWindow) return true;
            const renewDays = settings.renewDaysBefore ?? DEFAULT_RENEW_DAYS_BEFORE;
            if (!Number.isFinite(renewDays) || renewDays < 0) return false;
            if (validTo - now <= renewDays * DAY_MS) return false;
            return true;
        } catch {
            return false;
        }
    }

    #reusableMaterial(settings: AcmeSettings): TlsMaterial | null {
        const record = this.#currentMaterialRecord();
        const directoryUrl = canonicalAcmeDirectoryUrl(settings.directoryUrl);
        if (!record || !directoryUrl || record.directoryUrl !== directoryUrl) return null;
        // Parse and validate this one snapshot once. Returning the same object avoids a second
        // filesystem read replacing the material after its identity was checked.
        return this.#materialIsReusable(record.material, settings) ? record.material : null;
    }

    #accountKey() {
        let pem = readPersistedAcmeText(this.#directory, ACCOUNT_FILE);
        if (pem === null) {
            writeOwnerOnlyFileAtomic(this.#directory, ACCOUNT_FILE, generateAccountKeyPem());
            pem = readPersistedAcmeText(this.#directory, ACCOUNT_FILE);
            if (pem === null) throw new Error("persisted ACME account key is missing after write");
        }
        return loadAccountKey(pem);
    }

    /** Return existing material if still valid, otherwise issue a new certificate. */
    async ensure(): Promise<TlsMaterial> {
        this.#assertRunning();
        try {
            const settings = snapshotSettings(this.#deps.settings());
            const reusable = this.#reusableMaterial(settings);
            if (reusable) return reusable;
            const issued = await this.#issueForSettings(settings);
            const currentSettings = snapshotSettings(this.#deps.settings());
            if (!sameIssuanceSettings(settings, currentSettings)) throw issuanceSettingsChangedError();
            if (!this.#materialIsReusable(issued, currentSettings)) {
                throw new AcmeServiceError("Issued ACME certificate is not reusable", "CERTIFICATE_INVALID");
            }
            return issued;
        } catch (error) {
            throw reviewedIssueError(error);
        }
    }

    /** Run at most one issuance flow at a time; concurrent callers share the same result. */
    issue(): Promise<TlsMaterial> {
        return this.#issueForSettings(snapshotSettings(this.#deps.settings()));
    }

    #issueForSettings(settings: AcmeSettings): Promise<TlsMaterial> {
        if (this.#stopped) return Promise.reject(lifecycleCancelledError());
        if (this.#issueInFlight) {
            return this.#issueInFlightSettings && sameIssuanceSettings(this.#issueInFlightSettings, settings)
                ? this.#issueInFlight
                : Promise.reject(issuanceSettingsChangedError());
        }
        const controller = new AbortController();
        this.#issueAbort = controller;
        this.#issueInFlightSettings = settings;
        const operation = this.#issueOnce(controller.signal, settings).catch(error => {
            throw reviewedIssueError(error);
        });
        const tracked = operation.finally(() => {
            if (this.#issueInFlight === tracked) {
                this.#issueInFlight = null;
                this.#issueInFlightSettings = null;
            }
            if (this.#issueAbort === controller) this.#issueAbort = null;
        });
        this.#issueInFlight = tracked;
        return tracked;
    }

    /** Run the full ACME dns-01 flow and persist the resulting cert/key. */
    async #issueOnce(signal: AbortSignal, s: AcmeSettings): Promise<TlsMaterial> {
        this.#assertRunning(signal);
        if (!s.email) throw new AcmeServiceError("Let's Encrypt needs an account email", "EMAIL_REQUIRED");
        if (!s.domain) throw new AcmeServiceError("Let's Encrypt needs a domain", "DOMAIN_REQUIRED");
        const configuredHost = normalizedCertificateHost(s.domain);
        if (!configuredHost || configuredHost.kind === "ip") {
            throw new AcmeServiceError("Let's Encrypt DNS-01 needs a valid DNS name", "DOMAIN_INVALID");
        }
        const issuanceDomain = configuredHost.value;
        if (!s.cloudflareToken || !s.cloudflareZone) {
            throw new AcmeServiceError(
                "Let's Encrypt (dns-01) needs a Cloudflare API token and zone",
                "CLOUDFLARE_CONFIGURATION_REQUIRED"
            );
        }

        this.#logger.info("acme certificate issuance started");
        const client = new AcmeClient({
            fetch: this.#fetch ?? globalThis.fetch,
            accountKey: this.#accountKey(),
            directoryUrl: s.directoryUrl,
            signal
        });
        const issuanceDirectoryUrl = canonicalAcmeDirectoryUrl(s.directoryUrl);
        if (!issuanceDirectoryUrl) {
            throw new Error("accepted ACME directory URL is unavailable");
        }
        const dns = new CloudflareDns01({
            token: s.cloudflareToken,
            zone: s.cloudflareZone,
            fetch: this.#cfFetch,
            signal
        });

        await client.registerAccount(s.email);
        const order = await client.newOrder([issuanceDomain]);

        for (const authzUrl of order.authorizations) {
            const { challenge, domain } = await client.getDns01Challenge(authzUrl);
            const value = client.dns01Value(challenge.token);
            const recordId = await dns.setChallenge(domain || issuanceDomain, value);
            try {
                await this.#sleepWithSignal((s.propagationSeconds ?? 20) * 1000, signal);
                await client.submitChallenge(challenge.url);
                const result = await client.pollStatus(authzUrl, {
                    sleep: ms => this.#sleepWithSignal(ms, signal)
                });
                if (result.status !== "valid") {
                    throw new AcmeServiceError(
                        "ACME authorization did not become valid",
                        "AUTHORIZATION_INVALID"
                    );
                }
            } finally {
                await dns.removeChallenge(recordId);
            }
        }

        this.#assertRunning(signal);
        const { keyPem, csrDerB64Url } = await this.#deps.cert.generateKeyAndCsr(issuanceDomain);
        this.#assertRunning(signal);
        await client.finalize(order.finalize, csrDerB64Url);
        const finalOrder = await client.pollStatus(order.url, {
            sleep: ms => this.#sleepWithSignal(ms, signal)
        });
        if (finalOrder.status !== "valid" || !finalOrder.certificate) {
            throw new AcmeServiceError("ACME order did not become valid", "ORDER_INVALID");
        }
        const certPem = await client.downloadCertificate(finalOrder.certificate);
        this.#assertRunning(signal);
        const candidate = { key: keyPem, cert: certPem };
        if (!this.#materialIsReusable(candidate, s, false)) {
            throw new AcmeServiceError(
                "Issued ACME certificate does not match the requested identity",
                "CERTIFICATE_INVALID"
            );
        }
        if (!sameIssuanceSettings(s, snapshotSettings(this.#deps.settings()))) {
            throw issuanceSettingsChangedError();
        }

        // One owner-only record is the commit boundary for the certificate and its private key.
        // The atomic writer flushes the complete stage and parent directory, so a crash exposes
        // either the prior complete record or this complete record, never a mixed generation.
        const serializedMaterial = serializeMaterialRecord(candidate, issuanceDirectoryUrl);
        if (Buffer.byteLength(serializedMaterial) > PERSISTED_ACME_FILE_MAX_BYTES) {
            throw new AcmeServiceError(
                "Issued ACME certificate material is too large",
                "CERTIFICATE_INVALID"
            );
        }
        writeOwnerOnlyFileAtomic(this.#directory, MATERIAL_FILE, serializedMaterial);
        const persisted = this.#currentMaterialRecord();
        if (
            !persisted ||
            persisted.directoryUrl !== issuanceDirectoryUrl ||
            !this.#materialIsReusable(persisted.material, s, false)
        ) {
            throw new AcmeServiceError(
                "Persisted ACME certificate material is invalid",
                "CERTIFICATE_INVALID"
            );
        }
        const material = persisted.material;
        this.#assertRunning(signal);
        this.#deps.onCert?.(material);
        this.#logger.info("acme certificate issuance completed");
        return material;
    }

    async #sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
        this.#assertRunning(signal);
        await new Promise<void>((resolve, reject) => {
            let settled = false;
            const finish = (error?: unknown): void => {
                if (settled) return;
                settled = true;
                signal.removeEventListener("abort", onAbort);
                if (error === undefined) resolve();
                else reject(error);
            };
            const onAbort = (): void => finish(lifecycleCancelledError());
            signal.addEventListener("abort", onAbort, { once: true });
            void Promise.resolve()
                .then(() => {
                    this.#assertRunning(signal);
                    return this.#sleep(ms, signal);
                })
                .then(() => finish(), error => finish(error));
        });
        this.#assertRunning(signal);
    }

    #assertRunning(signal?: AbortSignal): void {
        if (this.#stopped || signal?.aborted) throw lifecycleCancelledError();
    }

    #logRenewalFailure(error: unknown): void {
        this.#logger.warn(
            `acme certificate renewal failed; ${formatSafeErrorMetadata(reviewedIssueError(error))}`
        );
    }

    /** Start a daily renewal check; reissues + hot-reloads when within the renew window. */
    startRenewal(intervalMs = 12 * 60 * 60 * 1000): void {
        // This service matches the daemon's one-shot lifecycle: once stopped, it cannot silently
        // create a fresh certificate-writing owner outside Supervisor startup.
        this.#assertRunning();
        if (this.#timer) return;
        this.#timer = setInterval(() => {
            if (this.#stopped) return;
            try {
                const settings = snapshotSettings(this.#deps.settings());
                if (!settings.enabled) return;
                if (this.#reusableMaterial(settings)) return;
                this.#logger.info("acme certificate renewal started");
                void this.#issueForSettings(settings).catch(error => this.#logRenewalFailure(error));
            } catch (error) {
                this.#logRenewalFailure(error);
            }
        }, intervalMs);
        // Don't keep the event loop alive solely for the renewal timer.
        (this.#timer as { unref?: () => void }).unref?.();
    }

    stop(): Promise<void> {
        if (this.#stopInFlight) return this.#stopInFlight;
        this.#stopped = true;
        if (this.#timer) clearInterval(this.#timer);
        this.#timer = null;
        this.#issueAbort?.abort();
        const issue = this.#issueInFlight;
        this.#stopInFlight = settlesWithin(issue, this.#shutdownTimeoutMs).then(drained => {
            if (!drained) {
                this.#logger.warn(
                    `acme shutdown drain incomplete; outcome=timed-out; timeoutMs=${this.#shutdownTimeoutMs}`
                );
                throw new AcmeServiceError("ACME shutdown did not complete", "SHUTDOWN_INCOMPLETE");
            }
        });
        return this.#stopInFlight;
    }
}
