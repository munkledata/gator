import type { Operation } from "../api/Operation";
import {
    buildTlsIssuanceOperations,
    createTlsIssuanceCoordinator,
    type TlsIssuanceCoordinator,
    type TlsIssuanceDeps
} from "../api/operations/adminOperations";
import { buildTlsStatusOperations } from "../api/operations/runtimeStatusOperations";
import type { ConfigService } from "../config/ConfigService";
import type { HealthStatus, Service } from "../core/lifecycle";
import type { Logger } from "../core/logger";
import type { ConfigStore } from "../data/config-db/ConfigStore";
import { AcmeService } from "./AcmeService";
import { LETS_ENCRYPT_PRODUCTION, LETS_ENCRYPT_STAGING } from "./acme/AcmeClient";
import {
    CertificateService,
    hostFromServerAddress,
    type TlsMaterial
} from "./CertificateService";
import {
    TlsListenerService,
    type TlsListenerServiceDeps,
    type TlsRuntimeStatus
} from "./TlsListenerService";

export interface TlsCompositionOptions {
    certsDir: string;
    privateTemporaryDirectory: string;
    configStore: Pick<ConfigStore, "getConfig">;
    configService: ConfigService;
    emit: TlsIssuanceDeps["emit"];
    createListener: TlsListenerServiceDeps["createListener"];
    logger: Logger;
}

export interface TlsCompositionService extends Service {
    status(): TlsRuntimeStatus;
}

export interface TlsComposition {
    service: TlsCompositionService;
    operations: Operation[];
}

/** Reduce the detailed TLS snapshot to fixed, non-secret health policy. */
function classifyTlsHealth(status: TlsRuntimeStatus): HealthStatus {
    if (!status.configuredEnabled) {
        const requiresAttention =
            status.serving || status.fallback || status.degraded || status.restartRequired;
        return requiresAttention
            ? {
                  ok: false,
                  detail: "TLS requires attention while disabled",
                  classification: { state: "degraded", requirement: "optional" }
              }
            : {
                  ok: true,
                  detail: "TLS is disabled",
                  classification: { state: "healthy", requirement: "optional" }
              };
    }

    if (!status.serving) {
        return {
            ok: false,
            detail: "TLS is enabled but not serving",
            classification: { state: "unhealthy", requirement: "required" }
        };
    }

    if (status.fallback || status.degraded || status.restartRequired) {
        return {
            ok: false,
            detail: "TLS is serving in a degraded state",
            classification: { state: "degraded", requirement: "required" }
        };
    }

    return {
        ok: true,
        detail: "TLS is serving",
        classification: { state: "healthy", requirement: "required" }
    };
}

/**
 * Compose certificate storage, ACME issuance/renewal, and the supervised HTTPS listener.
 * Configuration and the listener adapter are borrowed from the root; this owner contains the
 * ACME timer and listener lifecycle through the returned service.
 */
export function composeTls(options: TlsCompositionOptions): TlsComposition {
    const certificates = new CertificateService(options.certsDir, options.logger, {
        privateTemporaryDirectory: options.privateTemporaryDirectory
    });
    let applyIssuedCertificate: ((material: TlsMaterial) => void) | null = null;

    const acme = new AcmeService({
        certsDir: options.certsDir,
        cert: certificates,
        logger: options.logger,
        settings: () => {
            const config = options.configStore.getConfig();
            const configuredDomain = config.tlsDomain.trim();
            return {
                enabled: config.tlsMode === "letsencrypt",
                email: config.acmeEmail,
                domain: configuredDomain || hostFromServerAddress(config.serverAddress) || "",
                directoryUrl: config.acmeStaging ? LETS_ENCRYPT_STAGING : LETS_ENCRYPT_PRODUCTION,
                cloudflareToken: config.cloudflareDdnsApiToken,
                cloudflareZone:
                    config.cloudflareDdnsZone ||
                    (hostFromServerAddress(config.serverAddress)?.split(".").slice(-2).join(".") ?? "")
            };
        },
        onCert: material => {
            if (!applyIssuedCertificate) {
                throw new Error("TLS listener is unavailable");
            }
            applyIssuedCertificate(material);
        }
    });

    const listener = new TlsListenerService({
        settings: () => {
            const config = options.configStore.getConfig();
            const configuredDomain = config.tlsDomain.trim() || hostFromServerAddress(config.serverAddress) || "";
            return {
                enabled: config.tlsEnabled,
                port: config.tlsPort,
                mode: config.tlsMode,
                certPath: config.tlsCertPath,
                keyPath: config.tlsKeyPath,
                domain: configuredDomain
            };
        },
        certificates,
        acme,
        createListener: options.createListener,
        logger: options.logger
    });
    applyIssuedCertificate = material => {
        listener.reload(material, "letsencrypt");
    };

    const tlsIssuance = createTlsIssuanceCoordinator({
        configService: options.configService,
        emit: options.emit,
        logger: options.logger,
        issueCertificate: () => acme.issue(),
        status: () => listener.status()
    });
    let issuanceAdmissionOpen = false;
    let lifecycleGeneration = 0;
    let stopped = false;
    const service: TlsCompositionService = {
        name: listener.name,
        async start() {
            if (stopped) return;
            const generation = ++lifecycleGeneration;
            await listener.start();
            if (!stopped && generation === lifecycleGeneration) issuanceAdmissionOpen = true;
        },
        stop() {
            stopped = true;
            lifecycleGeneration += 1;
            issuanceAdmissionOpen = false;
            return listener.stop();
        },
        health: () => classifyTlsHealth(listener.status()),
        status: () => listener.status()
    };
    const admittedTlsIssuance: TlsIssuanceCoordinator = {
        issue(input) {
            if (!issuanceAdmissionOpen) {
                return Promise.reject(new Error("TLS issuance is unavailable"));
            }
            return tlsIssuance.issue(input);
        }
    };

    return {
        service,
        operations: [
            ...buildTlsIssuanceOperations({ tlsIssuance: admittedTlsIssuance }),
            ...buildTlsStatusOperations({ tls: service })
        ]
    };
}
