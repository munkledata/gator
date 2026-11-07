import {
    composeAdminOperations,
    type AdminOperationsComposition,
    type AdminOperationsCompositionOptions
} from "../api/composeAdminOperations";
import type { OperationRegistry } from "../api/registry";
import {
    composeTunnelApiListener,
    type TunnelApiListenerComposition,
    type TunnelApiListenerOptions
} from "../api/composeTunnelApiListener";
import { composeZrok, type ZrokComposition, type ZrokCompositionOptions } from "../networking/composeZrok";

export interface BackendRemoteAccessOptions {
    bodyLimit: TunnelApiListenerOptions["bodyLimit"];
    connectionTimeout: TunnelApiListenerOptions["connectionTimeout"];
    requestTimeout: TunnelApiListenerOptions["requestTimeout"];
    keepAliveTimeout: TunnelApiListenerOptions["keepAliveTimeout"];
    frameworkErrors: TunnelApiListenerOptions["frameworkErrors"];
    registry: OperationRegistry;
    auth: TunnelApiListenerOptions["auth"];
    sockets: TunnelApiListenerOptions["sockets"];
    logger: TunnelApiListenerOptions["logger"];
    zrokBinPath: string;
    configStore: ZrokCompositionOptions["configStore"];
    configService: ZrokCompositionOptions["configService"];
    emitToPhones: ZrokCompositionOptions["emitToPhones"];
    emitConfig: ZrokCompositionOptions["emitConfig"];
    pushNewServer: ZrokCompositionOptions["pushNewServer"];
    getLanIpv4: ZrokCompositionOptions["getLanIpv4"];
    webPushMutations: AdminOperationsCompositionOptions["webPushMutations"];
    fcmFirebaseMutations: AdminOperationsCompositionOptions["fcmFirebaseMutations"];
    cloudflareDdns: AdminOperationsCompositionOptions["cloudflareDdns"];
    sendLedger: AdminOperationsCompositionOptions["sendLedger"];
    version: AdminOperationsCompositionOptions["version"];
}

export interface BackendRemoteAccessComposition {
    tunnelApi: TunnelApiListenerComposition;
    zrok: ZrokComposition;
    adminOperations: AdminOperationsComposition;
}

/** Compose the tunnel target, Zrok control plane, then its registered admin operations. */
export function composeBackendRemoteAccess(options: BackendRemoteAccessOptions): BackendRemoteAccessComposition {
    const tunnelApi = composeTunnelApiListener({
        bodyLimit: options.bodyLimit,
        connectionTimeout: options.connectionTimeout,
        requestTimeout: options.requestTimeout,
        keepAliveTimeout: options.keepAliveTimeout,
        frameworkErrors: options.frameworkErrors,
        registry: options.registry,
        auth: options.auth,
        sockets: options.sockets,
        logger: options.logger
    });

    const zrok = composeZrok({
        binPath: options.zrokBinPath,
        configStore: options.configStore,
        configService: options.configService,
        getBackendTarget: tunnelApi.backendTarget,
        emitToPhones: options.emitToPhones,
        emitConfig: options.emitConfig,
        pushNewServer: options.pushNewServer,
        getLanIpv4: options.getLanIpv4,
        logger: options.logger
    });

    const adminOperations = composeAdminOperations({
        configService: options.configService,
        emit: options.emitConfig,
        publishServerAddressRotation: url => options.emitToPhones("new-server", url),
        webPushMutations: options.webPushMutations,
        fcmFirebaseMutations: options.fcmFirebaseMutations,
        cloudflareDdns: options.cloudflareDdns,
        networkTransitions: zrok.networkTransitions,
        sendLedger: options.sendLedger,
        version: options.version,
        // GET /api/v1/admin/status reports uptime counted from this moment.
        startedAt: Date.now()
    });
    options.registry.registerAll(adminOperations.operations);

    return { tunnelApi, zrok, adminOperations };
}
