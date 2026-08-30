import { X509Certificate } from "node:crypto";
import type {
    TlsCertificateSummary as SharedTlsCertificateSummary,
    TlsMode as SharedTlsMode,
    TlsRuntimeStatus as SharedTlsRuntimeStatus
} from "@bluebubbles/admin-contract";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import type { TlsMaterial } from "./CertificateService";

export type TlsMode = SharedTlsMode;
export type TlsCertificateSource = TlsMode;

export interface TlsListenerSettings {
    enabled: boolean;
    port: number;
    mode: TlsMode;
    certPath: string;
    keyPath: string;
    domain: string;
}

export type TlsCertificateSummary = SharedTlsCertificateSummary;

export type TlsRuntimeStatus = SharedTlsRuntimeStatus;

export type TlsReloadReason =
    | "no-listener"
    | "settings-changed"
    | "apply-failed"
    | "renewal-setup-failed";

export interface TlsReloadResult {
    applied: boolean;
    restartRequired: boolean;
    reason: TlsReloadReason | null;
}

export interface TlsListenerHandle {
    /** Bind the listener and return its actual port. Construction must reject invalid TLS material. */
    listen(options: { port: number; host: string }): Promise<number | void>;
    /** Throw unless this exact key/certificate pair became the live secure context. */
    setSecureContext(material: TlsMaterial): void;
    close(): Promise<void> | void;
}

export interface TlsListenerServiceDeps {
    settings: () => TlsListenerSettings;
    certificates: {
        loadFrom(certPath: string, keyPath: string): TlsMaterial;
        ensureSelfSigned(commonName: string, sans: string[]): Promise<TlsMaterial>;
    };
    acme: {
        ensure(): Promise<TlsMaterial>;
        startRenewal(): void;
        stop(): Promise<void> | void;
    };
    /**
     * The production factory creates Node's HTTPS secure context synchronously. That creation is
     * the final key/certificate-pair validation boundary for configured and persisted ACME data.
     */
    createListener(material: TlsMaterial): TlsListenerHandle;
    summarizeCertificate?: (cert: string) => TlsCertificateSummary;
    logger: Logger;
}

interface TlsCloseableResource {
    close(): Promise<void> | void;
}

/**
 * @internal Used by the production backend adapter and its lifecycle regression tests.
 *
 * Begin both independent production listener cleanups before awaiting either one. Every rejection
 * is owned by allSettled, then reduced to a fixed error that the listener service can safely
 * contain without retaining private adapter or socket details.
 */
export async function closeTlsListenerResources(
    socketIo: TlsCloseableResource | null,
    fastify: TlsCloseableResource
): Promise<void> {
    const socketIoClose = socketIo ? beginTlsResourceClose(() => socketIo.close()) : Promise.resolve();
    const fastifyClose = beginTlsResourceClose(() => fastify.close());
    const [socketIoResult, fastifyResult] = await Promise.allSettled([socketIoClose, fastifyClose]);

    if (socketIoResult.status === "rejected") {
        throw Object.assign(new Error("TLS listener resource shutdown failed"), {
            code: "TLS_SOCKET_IO_CLOSE_FAILED"
        });
    }
    if (fastifyResult.status === "rejected") {
        throw Object.assign(new Error("TLS listener resource shutdown failed"), {
            code: "TLS_FASTIFY_CLOSE_FAILED"
        });
    }
}

function beginTlsResourceClose(close: () => Promise<void> | void): Promise<void> {
    try {
        return Promise.resolve(close());
    } catch (error) {
        return Promise.reject(error);
    }
}

interface ActiveTlsState {
    source: TlsCertificateSource;
    certificate: TlsCertificateSummary;
    fallback: boolean;
}

const EMPTY_CERTIFICATE_SUMMARY: TlsCertificateSummary = {
    domain: null,
    certExpiry: null,
    issuer: null,
    subjectAltName: null
};

/**
 * Owns the built-in HTTPS listener and records what it actually serves.
 *
 * TLS enablement, port, mode, paths, and identity remain restart-only settings. Certificate bytes
 * may be hot-reloaded, but are described as applied only after the live Node listener accepts its
 * secure context. Status is parsed once from the material handed to that listener; it never
 * follows a newly configured path and accidentally describes bytes the listener has not loaded.
 */
export class TlsListenerService {
    readonly name = "tls";
    readonly #deps: TlsListenerServiceDeps;
    readonly #summarize: (cert: string) => TlsCertificateSummary;
    #bootSettings: TlsListenerSettings | null = null;
    #handle: TlsListenerHandle | null = null;
    #active: ActiveTlsState | null = null;
    #boundPort: number | null = null;
    #startingHandle: TlsListenerHandle | null = null;
    #started = false;
    #stopped = false;
    #generation = 0;
    #runtimeDegraded = false;
    #runtimeRestartRequired = false;
    #renewalOwned = false;
    #startWork: Promise<void> | null = null;
    #stopWork: Promise<void> | null = null;
    readonly #handleCloseWork = new WeakMap<TlsListenerHandle, Promise<void>>();

    constructor(deps: TlsListenerServiceDeps) {
        this.#deps = deps;
        this.#summarize = deps.summarizeCertificate ?? summarizeTlsCertificate;
    }

    start(): Promise<void> {
        if (this.#startWork) return this.#startWork;
        if (this.#started || this.#stopped) return Promise.resolve();
        this.#started = true;
        const generation = ++this.#generation;
        // Begin on the next microtask so #startWork owns every dependency callback, including a
        // synchronous custom-certificate loader that re-enters stop().
        this.#startWork = Promise.resolve().then(() => this.#startGeneration(generation));
        return this.#startWork;
    }

    async #startGeneration(generation: number): Promise<void> {
        if (!this.#isCurrent(generation)) return;
        const boot = snapshotSettings(this.#deps.settings());
        if (!this.#isCurrent(generation)) return;
        this.#bootSettings = boot;
        if (!boot.enabled) return;

        const configuredSource = sourceForSettings(boot);
        let prepared: { material: TlsMaterial; source: TlsCertificateSource; fallback: boolean };
        try {
            prepared = {
                material: await this.#materialFor(configuredSource, boot),
                source: configuredSource,
                fallback: false
            };
        } catch (error) {
            if (!this.#isCurrent(generation)) return;
            this.#runtimeDegraded = true;
            this.#log(
                "warn",
                `backend: tls setup failed; outcome=self-signed-fallback; ${formatSafeErrorMetadata(error)}`
            );
            const fallback = await this.#selfSignedFallback(boot, "tls fallback failed", generation);
            if (!fallback) return;
            prepared = fallback;
        }
        if (!this.#isCurrent(generation)) return;

        let handle: TlsListenerHandle;
        try {
            handle = this.#deps.createListener(prepared.material);
        } catch (error) {
            if (!this.#isCurrent(generation)) return;
            if (prepared.source === "self-signed") {
                this.#disableForListenerFailure(error);
                return;
            }

            this.#runtimeDegraded = true;
            this.#log(
                "warn",
                `backend: tls listener setup failed; outcome=self-signed-fallback; ${formatSafeErrorMetadata(error)}`
            );
            const fallback = await this.#selfSignedFallback(boot, "tls fallback failed", generation);
            if (!fallback) return;
            prepared = fallback;
            try {
                handle = this.#deps.createListener(prepared.material);
            } catch (fallbackError) {
                if (!this.#isCurrent(generation)) return;
                this.#disableForListenerFailure(fallbackError);
                return;
            }
        }
        if (!this.#isCurrent(generation)) {
            await this.#closeHandle(handle, "tls partial-listener cleanup failed");
            return;
        }
        this.#startingHandle = handle;

        try {
            const returnedPort = await handle.listen({ port: boot.port, host: "0.0.0.0" });
            if (!this.#isCurrent(generation)) {
                await this.#closeHandle(handle, "tls partial-listener cleanup failed");
                return;
            }
            const certificate = this.#certificateSummary(prepared.material.cert);
            if (!this.#isCurrent(generation)) {
                await this.#closeHandle(handle, "tls partial-listener cleanup failed");
                return;
            }
            this.#startingHandle = null;
            this.#handle = handle;
            this.#boundPort = validPort(returnedPort) ? returnedPort : boot.port;
            this.#active = {
                source: prepared.source,
                certificate,
                fallback: prepared.fallback
            };
            // An initial ACME issuance calls the reload hook before this first listener exists.
            // This listener now serves those returned bytes, so no transient no-listener result
            // survives successful startup.
            this.#runtimeRestartRequired = false;
            this.#log("info", "backend: listener started; listener=tls");
        } catch (error) {
            if (!this.#isCurrent(generation)) {
                await this.#closeHandle(handle, "tls partial-listener cleanup failed");
                return;
            }
            this.#startingHandle = null;
            this.#disableForListenerFailure(error);
            await this.#closeHandle(handle, "tls partial-listener cleanup failed");
            return;
        }

        // Renewal ownership follows the boot configuration, not the bytes serving right now.
        // A self-signed fallback still needs the ACME timer so it can recover without waiting for
        // an operator-triggered reload. A successful later reload reuses this one owner.
        if (configuredSource === "letsencrypt" && this.#isCurrent(generation)) this.#ensureRenewalOwner();
    }

    reload(material: TlsMaterial, source: TlsCertificateSource): TlsReloadResult {
        if (!this.#handle || !this.#active) {
            this.#runtimeRestartRequired = true;
            this.#log("warn", "backend: tls certificate reload skipped; outcome=restart-required; reason=no-listener");
            return { applied: false, restartRequired: true, reason: "no-listener" };
        }

        const current = snapshotSettings(this.#deps.settings());
        if (
            !this.#bootSettings ||
            !sameSettings(current, this.#bootSettings) ||
            sourceForSettings(current) !== source
        ) {
            this.#log(
                "warn",
                "backend: tls certificate reload skipped; outcome=restart-required; reason=settings-changed"
            );
            return { applied: false, restartRequired: true, reason: "settings-changed" };
        }

        // Snapshot the exact candidate before applying it. The summary function is intentionally
        // non-throwing at this boundary, while Node's setSecureContext remains the pair validator.
        let certificate: TlsCertificateSummary;
        try {
            certificate = this.#summarize(material.cert);
        } catch (error) {
            this.#runtimeDegraded = true;
            this.#runtimeRestartRequired = true;
            this.#log(
                "warn",
                `backend: tls certificate reload failed; outcome=restart-required; ${formatSafeErrorMetadata(error)}`
            );
            return { applied: false, restartRequired: true, reason: "apply-failed" };
        }
        try {
            this.#handle.setSecureContext(material);
        } catch (error) {
            this.#runtimeDegraded = true;
            this.#runtimeRestartRequired = true;
            this.#log(
                "warn",
                `backend: tls certificate reload failed; outcome=restart-required; ${formatSafeErrorMetadata(error)}`
            );
            return { applied: false, restartRequired: true, reason: "apply-failed" };
        }

        this.#active = { source, certificate: { ...EMPTY_CERTIFICATE_SUMMARY, ...certificate }, fallback: false };
        this.#runtimeDegraded = false;
        this.#runtimeRestartRequired = false;
        this.#log("info", "backend: tls certificate reload complete; outcome=applied");
        if (source === "letsencrypt" && !this.#ensureRenewalOwner()) {
            return { applied: true, restartRequired: true, reason: "renewal-setup-failed" };
        }
        return { applied: true, restartRequired: false, reason: null };
    }

    status(): TlsRuntimeStatus {
        const current = snapshotSettings(this.#deps.settings());
        const active = this.#active;
        const serving = this.#handle !== null && active !== null;
        let restartRequired = this.#runtimeRestartRequired;

        if (!this.#bootSettings) {
            restartRequired ||= current.enabled;
        } else {
            restartRequired ||= !sameSettings(current, this.#bootSettings);
            restartRequired ||= current.enabled !== serving;
            if (serving && active) restartRequired ||= active.source !== sourceForSettings(current);
        }

        return {
            configuredEnabled: current.enabled,
            configuredPort: current.port,
            configuredMode: current.mode,
            configuredCertificateSource: sourceForSettings(current),
            serving,
            boundPort: serving ? this.#boundPort : null,
            effectiveCertificateSource: serving ? active!.source : null,
            certificate: serving ? { ...active!.certificate } : null,
            fallback: serving ? active!.fallback : false,
            degraded: this.#runtimeDegraded,
            restartRequired
        };
    }

    stop(): Promise<void> {
        if (this.#stopWork) return this.#stopWork;
        this.#stopped = true;
        this.#generation += 1;

        // Revoke runtime truth synchronously, before either asynchronous owner is asked to stop.
        // A caller can therefore never observe "serving" after stop admission, even while a
        // listener close or ACME drain is still pending.
        const handles = [this.#handle, this.#startingHandle].filter(
            (handle, index, all): handle is TlsListenerHandle => handle !== null && all.indexOf(handle) === index
        );
        this.#handle = null;
        this.#startingHandle = null;
        this.#active = null;
        this.#boundPort = null;
        this.#renewalOwned = false;

        // Begin both independent shutdowns now. Promise.all below waits for both contained owners;
        // neither a slow/failing ACME drain nor a slow/failing listener close blocks the other from
        // starting. Waiting for #startWork makes this one retained stop sufficient for late material
        // or bind settlement as well.
        const listenerStops = handles.map(handle =>
            this.#closeHandle(handle, "tls listener shutdown failed")
        );
        const renewalStop = beginTlsResourceClose(() => this.#deps.acme.stop()).catch((error: unknown) => {
            this.#log(
                "warn",
                `backend: tls renewal shutdown failed; outcome=incomplete; ${formatSafeErrorMetadata(error)}`
            );
            throw error;
        });
        this.#stopWork = Promise.allSettled([
            renewalStop,
            ...listenerStops,
            this.#startWork ?? Promise.resolve()
        ]).then(outcomes => {
            if (outcomes.some(outcome => outcome.status === "rejected")) {
                throw new Error("TLS shutdown did not complete");
            }
        });
        return this.#stopWork;
    }

    async #materialFor(source: TlsCertificateSource, settings: TlsListenerSettings): Promise<TlsMaterial> {
        if (source === "custom") return this.#deps.certificates.loadFrom(settings.certPath, settings.keyPath);
        if (source === "letsencrypt") return this.#deps.acme.ensure();
        return this.#selfSignedMaterial(settings);
    }

    async #selfSignedFallback(
        settings: TlsListenerSettings,
        failureLabel: string,
        generation: number
    ): Promise<{ material: TlsMaterial; source: "self-signed"; fallback: true } | null> {
        try {
            const material = await this.#selfSignedMaterial(settings);
            if (!this.#isCurrent(generation)) return null;
            return {
                material,
                source: "self-signed",
                fallback: true
            };
        } catch (error) {
            if (!this.#isCurrent(generation)) return null;
            this.#runtimeDegraded = true;
            this.#log(
                "error",
                `backend: ${failureLabel}; outcome=listener-disabled; ${formatSafeErrorMetadata(error)}`
            );
            return null;
        }
    }

    #selfSignedMaterial(settings: TlsListenerSettings): Promise<TlsMaterial> {
        const identity = settings.domain.trim();
        return this.#deps.certificates.ensureSelfSigned(
            identity || "Gator",
            identity ? [identity] : []
        );
    }

    #disableForListenerFailure(error: unknown): void {
        this.#runtimeDegraded = true;
        this.#log(
            "error",
            `backend: tls listener failed; outcome=listener-disabled; ${formatSafeErrorMetadata(error)}`
        );
    }

    #closeHandle(handle: TlsListenerHandle, failureLabel: string): Promise<void> {
        // Every close request represents a lifecycle boundary. In particular, an early close can
        // finish while listen() is still pending and that pending listen can subsequently make a
        // resource live. Serialize requests, but always perform a fresh physical close after the
        // earlier one settles instead of permanently memoizing the first close promise.
        const previous = this.#handleCloseWork.get(handle);
        const work = previous
            ? previous.then(
                  () => this.#closeHandleOnce(handle, failureLabel),
                  () => this.#closeHandleOnce(handle, failureLabel)
              )
            : this.#closeHandleOnce(handle, failureLabel);
        this.#handleCloseWork.set(handle, work);
        return work;
    }

    async #closeHandleOnce(handle: TlsListenerHandle, failureLabel: string): Promise<void> {
        try {
            await handle.close();
        } catch (error) {
            this.#log(
                "warn",
                `backend: ${failureLabel}; outcome=incomplete; ${formatSafeErrorMetadata(error)}`
            );
            throw error;
        }
    }

    #ensureRenewalOwner(): boolean {
        if (this.#renewalOwned) return true;
        try {
            this.#deps.acme.startRenewal();
            this.#renewalOwned = true;
            return true;
        } catch (error) {
            this.#runtimeDegraded = true;
            this.#runtimeRestartRequired = true;
            this.#log(
                "warn",
                `backend: tls renewal setup failed; outcome=restart-required; ${formatSafeErrorMetadata(error)}`
            );
            return false;
        }
    }

    #isCurrent(generation: number): boolean {
        return !this.#stopped && this.#generation === generation;
    }

    #certificateSummary(cert: string): TlsCertificateSummary {
        try {
            const summary = this.#summarize(cert);
            return { ...EMPTY_CERTIFICATE_SUMMARY, ...summary };
        } catch (error) {
            this.#runtimeDegraded = true;
            this.#log(
                "warn",
                `backend: tls certificate summary failed; outcome=metadata-unavailable; ${formatSafeErrorMetadata(error)}`
            );
            return { ...EMPTY_CERTIFICATE_SUMMARY };
        }
    }

    #log(level: "info" | "warn" | "error", message: string): void {
        // Listener failures are deliberately contained so a hostile/misconfigured TLS surface
        // cannot take down the primary daemon. A custom logging sink is not allowed to undo that.
        try {
            this.#deps.logger[level](message);
        } catch {
            // Best-effort diagnostic only.
        }
    }
}

function snapshotSettings(settings: TlsListenerSettings): TlsListenerSettings {
    return {
        enabled: settings.enabled,
        port: settings.port,
        mode: settings.mode,
        certPath: settings.certPath,
        keyPath: settings.keyPath,
        domain: settings.domain
    };
}

function sameSettings(left: TlsListenerSettings, right: TlsListenerSettings): boolean {
    return (
        left.enabled === right.enabled &&
        left.port === right.port &&
        left.mode === right.mode &&
        left.certPath === right.certPath &&
        left.keyPath === right.keyPath &&
        left.domain === right.domain
    );
}

/** Preserve the old rule: a complete custom path pair wins even when tlsMode says otherwise. */
function sourceForSettings(settings: TlsListenerSettings): TlsCertificateSource {
    if (settings.mode === "custom" || (settings.certPath && settings.keyPath)) return "custom";
    return settings.mode;
}

function validPort(value: number | void): value is number {
    return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65_535;
}

function commonName(distinguishedName: string): string | null {
    return /(?:^|\n|,)CN=([^\n,/]+)/.exec(distinguishedName)?.[1]?.trim() || null;
}

/** Parse one in-memory certificate snapshot; callers never need to reopen configured paths. */
export function summarizeTlsCertificate(cert: string): TlsCertificateSummary {
    try {
        const parsed = new X509Certificate(cert);
        const expiry = new Date(parsed.validTo);
        return {
            domain: commonName(parsed.subject ?? ""),
            certExpiry: Number.isFinite(expiry.getTime()) ? expiry.toISOString() : null,
            issuer: commonName(parsed.issuer ?? "") ?? (parsed.issuer ? parsed.issuer.split("\n")[0]! : null),
            subjectAltName: parsed.subjectAltName ?? null
        };
    } catch {
        return { ...EMPTY_CERTIFICATE_SUMMARY };
    }
}
