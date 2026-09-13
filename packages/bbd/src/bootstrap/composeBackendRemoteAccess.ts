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
    readZrokBinPath: () => string;
    configStore: ZrokCompositionOptions["configStore"];
    configService: ZrokCompositionOptions["configService"];
    emitToAuthed: ZrokCompositionOptions["emitToAuthed"];
    emitConfig: ZrokCompositionOptions["emitConfig"];
    pushNewServer: ZrokCompositionOptions["pushNewServer"];
    readGetLanIpv4: () => ZrokCompositionOptions["getLanIpv4"];
    webPushMutations: AdminOperationsCompositionOptions["webPushMutations"];
    fcmFirebaseMutations: AdminOperationsCompositionOptions["fcmFirebaseMutations"];
    cloudflareDdns: AdminOperationsCompositionOptions["cloudflareDdns"];
    helperReinjection: AdminOperationsCompositionOptions["helperReinjection"];
    version: AdminOperationsCompositionOptions["version"];
    readStartedAt: () => number;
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
        binPath: options.readZrokBinPath(),
        configStore: options.configStore,
        configService: options.configService,
        getBackendTarget: tunnelApi.backendTarget,
        emitToAuthed: options.emitToAuthed,
        emitConfig: options.emitConfig,
        pushNewServer: options.pushNewServer,
        getLanIpv4: options.readGetLanIpv4(),
        logger: options.logger
    });

    const adminOperations = composeAdminOperations({
        configService: options.configService,
        emit: options.emitConfig,
        publishServerAddressRotation: url => options.emitToAuthed("new-server", url),
        webPushMutations: options.webPushMutations,
        fcmFirebaseMutations: options.fcmFirebaseMutations,
        cloudflareDdns: options.cloudflareDdns,
        networkTransitions: zrok.networkTransitions,
        helperReinjection: options.helperReinjection,
        version: options.version,
        startedAt: options.readStartedAt()
    });
    options.registry.registerAll(adminOperations.operations);

    return { tunnelApi, zrok, adminOperations };
}
